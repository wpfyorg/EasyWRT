# AdGuard Home

Open **Settings → AdGuard Home**. If you’ve already connected, EasyWRT uses the saved login automatically. Your OpenWrt password and AdGuard Home password are separate. EasyWRT can’t recover either password from its hash.

If you just installed AdGuard Home, finish its setup first. When EasyWRT detects the setup wizard, open it on your trusted home network, create your administrator account, then return and choose **Refresh**. Installation alone doesn’t route DNS through AdGuard Home.

If EasyWRT can’t find the settings page, check that AdGuard Home is running and that its web address in `/etc/adguardhome/adguardhome.yaml` belongs to this router. A private IPv4 address must be assigned to the router itself. EasyWRT won’t forward saved credentials to a different address or port.

- **Connect using router access** creates a separate, random AdGuard Home administrator without resetting existing users. Review the package installation and brief DNS interruption before confirming. This requires the supported OpenWrt service layout, local HTTP, a canonical users section, Python with bcrypt, curl and stat. During setup a private backup is kept for rollback. **Disconnect EasyWRT** removes this account and restarts the service. Disconnect before uninstalling EasyWRT.
- Alternatively, choose **Use an existing AdGuard Home account** over HTTPS or a trusted localhost SSH tunnel. Choose **Sign in once** for temporary access or **Save login on router** to remember the account. **Forget saved login** removes that saved access without removing the original user.
- Saved credentials are in `/etc/easywrt-protection/access.json` (root only, mode 0600). Protect backups containing this file. Grant protection management only to trusted administrators. Block history can reveal client addresses and domains.
- The quick switch controls AdGuard Home protection or adblock-fast with plain dnsmasq, dnsproxy or https-dns-proxy. The latter three require an unambiguous active dnsmasq.servers configuration. Their switch pauses generated blocking rules and reloads dnsmasq without changing upstream settings. List regeneration or reboot can end a pause. Unsupported combinations have no switch.

- Review protection, filter lists, Safe Search, query logging and upstreams. AdGuard changes take effect immediately after confirmation, not through staged router settings.
- Expand a recent block to see the time, reason, client, matching list and simple rule if reported. Allowing a domain creates an exception for that name and its subdomains for all devices, not just the selected client or page. Remove the exception to restore normal rule matching. Advanced rules are retained.
- Add a public HTTPS list, refresh enabled lists, rename, disable or remove a subscription. Existing subscription URLs are not exposed to the browser.
- Device filtering uses existing persistent AdGuard clients. Device details show exact identifiers and matching recent blocks. Pause disables filtering, Safe Search, safe browsing, parental controls and service blocking for that client **until manually resumed**. It does not stop DNS or logging. Network ranges cannot be paused here. Use stable IDs. Resume before renaming a client, changing its IDs or removing EasyWRT. The private `/etc/adguardhome/.easywrt-pauses.json` stores only the identifiers and settings needed for recovery; if an operation times out, check the client in AdGuard Home before retrying.

The dashboard uses aggregate counts from the optional AdGuard Home log source under DNS Activity. Its window starts with the first available log batch and resets with activity. Counts can lag; live API statistics use AdGuard's own time range. No credentials are needed for the widget. The rankings omit blocked queries and [router loopback requests](latency.md); they are not visit counts.

[DNS and Wi-Fi](profiles.md) is separate: the five profiles stage changes for existing services. They do not install or start a resolver. Do not use a behind-dnsmasq preset on a router already running AdGuard Home as the primary DNS listener.
