# Internet Latency and DNS activity

Internet Latency ships disabled. When enabled, the router resolves each enabled
target once per cycle (every 60 seconds by default). Google, Microsoft and
Cloudflare are the default targets. The three measurement attempts do not
each repeat the lookup. Icon downloads can also trigger DNS queries.

The monitor uses the system resolver. If queries reach dnsmasq via loopback,
the activity collector already ignores them. For queries sourced from a
router interface, the collector also excludes exact local IPv4 and IPv6
addresses from `ip addr show`. It refreshes the list on demand at most once
every ten seconds. If enumeration fails it retains the last successful list
(initially empty), so new router addresses may temporarily be counted.

For AdGuard Home, EasyWRT excludes loopback sources (127.0.0.0/8, ::1 and mapped IPv4 loopback) from rankings. When a local forwarding resolver hides clients behind loopback, those queries cannot be separated from router lookups. The AdGuard widget reports all logged requests and blocks, not the narrower activity rankings. No AdGuard rule is changed.

No target name is filtered. Devices querying the same names still count,
including during a probe. Existing totals cannot be corrected retrospectively
because activity stores domain counts, not query sources.
