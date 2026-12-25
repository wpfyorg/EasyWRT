# Timeline and regional traffic (r25 pilot)

**Timeline** reads recent events from this router’s log. It does not retrieve logs from paired access points. Filters cannot recover rotated messages or events that happened before recording started. The view shows at most 400 events, not raw logs. Device names come from the current client list and may change.

**Insights → Live connections** uses LuCI connection tracking. Install `easywrt-addon-analytics` from Add-ons for the Regions tab, local country lookup and optional history. Installation alone does not start recording. An administrator can change the following options under **Insights → Regions → Collection settings**:

- **Keep timeline events** stores up to 500 recent events, including times and device identifiers.
- **Sample regional traffic** records estimated bytes and observed connections by country and client IP, not a list of destination IPs. Previous connection tuples stay in RAM. Install country data before enabling this option; unknown destinations cannot be classified retroactively.
- **Use the approved USB drive** requires the Storage add-on, a managed drive and approval for automatic reattachment. If the drive is missing at boot, recording waits for it. There is no fallback to router flash. Reconnect the approved drive before restarting the service.

Save to apply. Turning both collectors off stops the service. With both off after a reboot, Timeline shows only recent router logs until the sampler runs again and restores saved events. To change USB drives, turn off USB storage in collection settings first, select the replacement in Log Storage, [approve it as root](storage.md), then select USB again in collection settings. This checks the new drive for conflicting history. Switching between router storage and the approved USB drive requests a stop before changing location. An old sampler cannot save to the new location. If the destination contains different saved history, the switch is refused. To keep both histories, first turn off both collectors without changing location. Once stopped, privately back up and move aside the destination’s `events.json` and `regions.json` before retrying. When returning to router storage, these files are in `/etc/easywrt-analytics/`; the old drive need not be connected. Do not move the marker or GeoIP files. If history cannot be restored, recording waits and the service log reports the failure once. Disabling collection or removing the package does not delete existing history. A reinstall with existing enabled settings resumes collection. Treat router backups and the USB drive as private.

## Country data

No database is bundled, downloaded or queried online. On a computer, prepare a licensed, non-overlapping IPv4/IPv6 range CSV in one of these forms:

- Headerless country CSV: three columns, `start,end,code`, for example `1.0.0.0,1.0.0.255,AU`.
- Headerless DB-IP City Lite CSV: four or more columns, `start,end,continent,country,...`. The third column is the continent code (`NA` means North America), not the country; the country is the fourth column. Extra columns are ignored.
- CSV with a named header row: columns named `ip_start`/`ip_end`/`country_code` (or `start`/`end`/`code`; also `ip_from`/`ip_to` and `iso2`/`country`) in any order. Other columns are ignored.

Country codes are two-letter ISO codes, stored uppercase. Ranges must be in the same IP family with start before end and must not overlap; adjacent ranges with the same code are merged. Rows with an empty country code are skipped, and empty lines and lines starting with `#` are ignored. Invalid or ambiguous rows, including a malformed first row, stop the build with an error.

Run `python3 tools/build-geoip.py countries.csv output` and check the size of both files against the router’s free overlay space. Copy `geoip4.bin` and `geoip6.bin` into `/etc/easywrt-analytics/` as root, with directory mode `0700` and file mode `0600`. Use regular files, not links. Refresh Insights after replacing the files. The local map uses simplified public-domain Natural Earth country outlines. Locations describe IP address ranges, not people or physical server locations.

## Coverage and retention

The sampler compares conntrack counters about every 30 seconds for private IPv4 and unique-local IPv6 sources, excluding local router addresses. The first observation establishes a baseline. Short connections, hardware-offloaded traffic, missing accounting counters and globally addressed IPv6 clients can be missed. A sample tracks up to 2,048 tuples. These totals will not match billing or the separate Activity counters. DNS rankings count queries, not bytes.

A route label needs a matching reply-side NAT address on an active default uplink or WireGuard interface. Ambiguous routes stay unknown. Marks alone do not prove the route. Live country and exit enrichment is bounded to 256 lookups and 256 verified flows per refresh.

The sampler keeps up to 24 hourly and 90 daily buckets, subject to a 512 KiB limit per history file. Busy networks can lose older detail sooner. RAM state lives in `/tmp/easywrt-analytics`. Checkpoints go to `/etc/easywrt-analytics` about once a day or to the approved USB volume about once an hour, and on orderly service stop. Unexpected power loss can discard uncheckpointed samples. The country indexes are separate from these limits.
