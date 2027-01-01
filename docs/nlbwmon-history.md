# Preserve bandwidth history across reboots

The r24 Traffic package leaves nlbwmon settings alone at install time. On a router with a RAM database, first back up `/etc/config/nlbwmon` and the current `/var/lib/nlbwmon` files. Then run once as root during a quiet period:

```sh
/usr/libexec/easywrt-traffic-persist enable
```

The same switch is in Insights > Collection settings (Keep traffic history after restart). This commits the live counters, briefly stops accounting, verifies the database copy under `/etc/easywrt/nlbwmon` on internal storage, changes the native `database_directory`, then starts nlbwmon and checks its client. Routing is not stopped. The RAM files are retained until reboot. Do not run concurrently with other configuration or package changes. If migration or the first start fails, the helper stops nlbwmon, restores the original `database_directory` setting, restarts nlbwmon and checks its client, keeping both copies. If saving that rollback setting fails, it still restarts and checks nlbwmon using the directory currently in the saved configuration, then reports the configuration failure.

The helper requires one enabled, running nlbwmon instance, no pending UCI changes, standard RAM paths and a 6h, 12h, 24h or 1d commit interval (or the default). If a saved copy from an earlier use exists, its months are merged with the current history; for a month in both places the larger file is kept, and the earlier folder stays as `/etc/easywrt/nlbwmon.previous`. It refuses unsafe entries, more than 8 MiB of current and saved history combined, or less than 4 MiB remaining free. These are migration checks, not future storage quotas. Monitor flash usage as monthly databases accumulate. Saved totals include device identifiers and are root-only.

Verify with `uci get 'nlbwmon.@nlbwmon[0].database_directory'` and `nlbw -c list`. The existing commit schedule is unchanged. A hard power loss can lose changes since the last commit; this does not guarantee history across firmware replacement or a factory reset.

Removing Traffic does not change the native settings. To return to RAM, turn off the switch in Insights > Collection settings or run `/usr/libexec/easywrt-traffic-persist disable`. It briefly stops accounting, copies the latest history into the RAM directory, restores the original database path, restarts nlbwmon and checks it; on failure it restores the saved configuration. The saved copy under `/etc/easywrt/nlbwmon` is kept and is never deleted by the helper.
