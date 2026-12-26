# Timeline and regional traffic (r25 pilot)

**Timeline** reads recent events from this router’s log. It does not retrieve logs from paired access points. Filters cannot recover rotated messages or events that happened before recording started. The view shows at most 400 events, not raw logs. Device names come from the current client list and may change.

**Insights → Live connections** uses LuCI connection tracking. Install `easywrt-addon-analytics` from Add-ons for the Regions tab, local country lookup and optional history. Installation alone does not start recording. An administrator can change the following options under **Insights → Regions → Collection settings**:

- **Keep timeline events** stores up to 500 recent events, including times and device identifiers.
- **Sample regional traffic** records estimated bytes and observed connections by country and client IP, not a list of destination IPs. Previous connection tuples stay in RAM. Install country data before enabling this option; unknown destinations cannot be classified retroactively.
- **Use the approved USB drive** requires the Storage add-on, a managed drive and approval for automatic reattachment. If the drive is missing at boot, recording waits for it. There is no fallback to router flash. Reconnect the approved drive before restarting the service.

Save to apply. Turning both collectors off stops the service. With both off after a reboot, Timeline shows only recent router logs until the sampler runs again and restores saved events. To change USB drives, turn off USB storage in collection settings first, select the replacement in Log Storage, [approve it as root](storage.md), then select USB again in collection settings. This checks the new drive for conflicting history. Switching between router storage and the approved USB drive requests a stop before changing location. An old sampler cannot save to the new location. If the destination contains different saved history, the switch is refused. To keep both histories, first turn off both collectors without changing location. Once stopped, privately back up and move aside the destination’s `events.json` and `regions.json` before retrying. When returning to router storage, these files are in `/etc/easywrt-analytics/`; the old drive need not be connected. Do not move the marker or country data files. If history cannot be restored, recording waits and the service log reports the failure once. Disabling collection or removing the package does not delete existing history. A reinstall with existing enabled settings resumes collection. Treat router backups and the USB drive as private.

## Country data

Nothing is downloaded until you ask. Under **Insights → Regions**, an administrator can select **Download country data**. The router fetches `packages/geoip/geoip.bin.gz` (about 2 MB) and its `.sha256` file from this repository with `uclient-fetch`, checks the checksum, and installs `/etc/easywrt-analytics/geoip.bin` (about 5 MB, directory mode `0700`, file mode `0600`). It needs about 4 MB of free RAM in `/tmp` and 5 MB of free router storage. If there is not enough space, it stops before writing and shows how much is needed. Lookups stay on the router; no addresses are sent anywhere. Select the button again later to replace the file with a newer copy.

The published file is built from the [DB-IP](https://db-ip.com) IP to Country Lite database (CC BY 4.0). Insights shows "IP Geolocation by DB-IP" with regional results.

To build your own file, prepare a licensed, non-overlapping IPv4/IPv6 range CSV in one of these forms:

- Headerless country CSV: three columns, `start,end,code`, for example `1.0.0.0,1.0.0.255,AU`. The DB-IP Country Lite CSV uses this form.
- Headerless DB-IP City Lite CSV: four or more columns, `start,end,continent,country,...`. The third column is the continent code (`NA` means North America), not the country; the country is the fourth column. Extra columns are ignored.
- CSV with a named header row: columns named `ip_start`/`ip_end`/`country_code` (or `start`/`end`/`code`; also `ip_from`/`ip_to` and `iso2`/`country`) in any order. Other columns are ignored.

Country codes are two-letter ISO codes, stored uppercase. Ranges must be in the same IP family with start before end and must not overlap; adjacent ranges with the same code are merged. Rows with an empty country code or `ZZ` are treated as unknown, and empty lines and lines starting with `#` are ignored. Invalid or ambiguous rows, including a malformed first row, stop the build with an error.

Run `python3 tools/build-geoip.py countries.csv output`, then copy `output/geoip.bin` to `/etc/easywrt-analytics/geoip.bin` as root, with directory mode `0700` and file mode `0600`. Use a regular file, not a link. Refresh Insights after replacing the file. The older `geoip4.bin` and `geoip6.bin` files are no longer read and can be deleted. IPv6 lookups use the first 64 bits of the address, so a /64 network shared by two countries is shown as the first one. The local map uses simplified public-domain Natural Earth country outlines. Locations describe IP address ranges, not people or physical server locations.

To publish a new copy: `gzip -9 -n -c output/geoip.bin > packages/geoip/geoip.bin.gz`, `sha256sum geoip.bin.gz > geoip.bin.gz.sha256` inside `packages/geoip/`, and update `SIZE` in `overlay/usr/share/ucode/cortex/geoip.uc` to the new compressed and unpacked sizes.

## Network providers

Live connections show the network advertising a destination IP. A hosting network can serve many apps. Unknown networks keep the IP alone. The router checks up to 256 distinct public destinations per refresh locally.

Download and decompress the [DB-IP IP to ASN Lite CSV](https://db-ip.com/db/download/ip-to-asn-lite) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). Verify the uncompressed CSV against the publisher's checksum. Run `python3 tools/build-geoip.py --asn asn.csv output`. This converts the ranges to a searchable index and applies EasyWRT's short network names. Install `output/providers.bin` as `/etc/easywrt-analytics/providers.bin` with the same ownership and permissions as the country file. Rebuild with a new monthly CSV to update it. Reload Insights after replacing the index.

Select a country to compare the networks serving its traffic. Each hourly and daily country record keeps byte counts for up to 24 providers. Earlier traffic, missing lookups and providers beyond the limit count toward **Unattributed**. The sampler keeps no destination IPs on disk. Percentages use the entire selected country’s traffic for the period.

## Coverage and retention

The sampler compares conntrack counters about every 30 seconds for private IPv4 and unique-local IPv6 sources, excluding local router addresses. The first observation establishes a baseline. Short connections, hardware-offloaded traffic, missing accounting counters and globally addressed IPv6 clients can be missed. A sample tracks up to 2,048 tuples. These totals will not match billing or the separate Activity counters. DNS rankings count queries, not bytes.

A route label needs a matching reply-side NAT address on an active default uplink or WireGuard interface. Ambiguous routes stay unknown. Marks alone do not prove the route. Live country and exit enrichment is bounded to 256 lookups and 256 verified flows per refresh.

The sampler keeps up to 24 hourly and 90 daily buckets, subject to a 512 KiB limit per history file. Busy networks can lose older detail sooner. RAM state lives in `/tmp/easywrt-analytics`. Checkpoints go to `/etc/easywrt-analytics` about once a day or to the approved USB volume about once an hour, and on orderly service stop. Unexpected power loss can discard uncheckpointed samples. The country data file is separate from these limits.

When **Keep timeline events** is on, the sampler also records a small device history for the time machine. Each sample stores a keyframe and then only changes for known clients and paired access points: name, online state, IPv4 address, uplink (router, access point or wired port), band, SSID, signal, and when the current online state began. This history is kept in `states.json` in the same RAM folder and checkpoints as the other history, at the same write frequency. It is limited to 1 MiB on router flash and 16 MiB on the approved USB drive, dropping the oldest changes first. Timeline Wi-Fi events also show the recorded name, IP, SSID and band when available. Turning the option off stops recording; the existing history stays until replaced by new data.
