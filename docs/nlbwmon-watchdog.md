# nlbwmon watchdog

`easywrt-nlbwmon-watchdog` recovers a running, enabled, procd-managed `nlbwmon`
daemon that stops answering queries. It is a separate service and never edits
`nlbwmon` configuration, database files or the `nlbwmon` init script.

## Operation

- Every 30 seconds it checks `/usr/sbin/nlbw -c list` with a bounded 5-second
  client probe (no `timeout` command). Each client is killed and reaped if it
  exceeds the bound. Timing uses monotonic seconds from `/proc/uptime`
  (integer seconds, so a probe may finish just under a second past its limit).
- It only considers the daemon when `/etc/init.d/nlbwmon` and `/usr/sbin/nlbwmon`
  exist, `/etc/rc.d/S??nlbwmon` is enabled, and `ubus call service list` reports
  exactly one running `nlbwmon` instance whose `/proc/<pid>/cmdline` starts with
  `/usr/sbin/nlbwmon` (not an `nlbw` client).
- New daemon PIDs get a 90-second startup grace period. Three consecutive
  genuine timeouts on the same PID are required. Fast errors, empty output, low
  traffic, a single transient timeout, a stopped/disabled daemon, a changed PID,
  package-manager lock activity and a concurrent recovery never trigger a
  restart.
- While a cooldown is active, the watchdog does no `ubus` or `nlbw` probes and
  performs no recovery. It only checks the monotonic clock and cooldown stamp.
- Before acting it rechecks the PID and service state, confirms with one more
  bounded probe and attempts a bounded `nlbw -c commit`. It checks again
  after the commit and skips the restart if the monitor responds, its PID
  changes or a package operation is detected. Only then does it record a
  900-second cooldown under `/var/run/easywrt-nlbwmon-watchdog/` and run
  `/etc/init.d/nlbwmon restart`. It verifies that a new PID answers a query.
  The watchdog limits its wait, but doesn't kill a restart between stop and
  start. It never deletes database files. Malformed and obsolete wall-clock
  cooldown stamps do not block recovery indefinitely.
- Recovery is serialized with a kernel `flock` on file descriptor 9 held on
  `/var/run/easywrt-nlbwmon-watchdog/recovery.flock` in a private state
  directory. No PID directory or stale PID cleanup is used.
- Package-manager activity skips recovery: the EasyWRT add-on lock directory,
  `flock` on `/var/lock/opkg.lock` and `/lib/apk/db/lock`, and OPKG `lockf`
  (POSIX) locks detected through `/proc/locks` by device and inode. If a
  lock path is not a regular file, or `/proc/locks` cannot be read on a real
  router, recovery is skipped rather than risked.
- Restrained syslog messages use the tag `easywrt-nlbwmon-watchdog` and contain
  no client identifiers.

## Limitations

- Cooldown and serialization state live in RAM and reset on reboot. After a
  recovery, no probes or further recovery happen until the cooldown expires.
- Bounded probes use integer monotonic seconds and BusyBox tools, so timeout
  precision is about one second plus process cleanup time. They do not depend
  on the `timeout` command.
- Without device information, a matching inode alone defers recovery. On a
  router with an OPKG lock file but no `/proc/locks`, recovery is skipped.
- The watchdog only restarts an already enabled procd-managed `nlbwmon`; it
  does not configure, enable or start `nlbwmon` itself.
- It does not manage package files, overwrite user files or delete side-loaded
  files during an upgrade. See the upgrade notes below.

## Disable and remove

```sh
# Disable only the watchdog; nlbwmon keeps running unchanged.
/etc/init.d/easywrt-nlbwmon-watchdog stop
/etc/init.d/easywrt-nlbwmon-watchdog disable

# Remove the standalone files after disabling.
rm -f /etc/init.d/easywrt-nlbwmon-watchdog /usr/libexec/easywrt-nlbwmon-watchdog
rm -rf /var/run/easywrt-nlbwmon-watchdog
```

The `easywrt-addon-traffic` pilot package hook enables and starts the watchdog on
install or upgrade, and stops and disables it on removal. `/usr/libexec/easywrt-services`
does not manage the watchdog. Disabling or stopping `nlbwmon` itself is enough
to stop watchdog recovery because no enabled procd instance is found.

## Standalone side-load on OpenWrt 25.12.6 r21

Only these two files are needed; no EasyWRT core upgrade or other package change
is required:

- `/etc/init.d/easywrt-nlbwmon-watchdog` (mode `0755`)
- `/usr/libexec/easywrt-nlbwmon-watchdog` (mode `0755`)

Copy both files to the router, then run:

```sh
chmod 755 /etc/init.d/easywrt-nlbwmon-watchdog /usr/libexec/easywrt-nlbwmon-watchdog
/etc/init.d/easywrt-nlbwmon-watchdog enable
/etc/init.d/easywrt-nlbwmon-watchdog start
```

It uses built-in OpenWrt tools (`ubus`, `jsonfilter`, `flock`, `logger`,
BusyBox `sleep`/`kill`). If `flock` or state cannot be used, recovery is skipped
rather than risked. Test first on a disposable router or with a backup and wired
recovery access; a recovery action intentionally restarts `nlbwmon` and the
cooldown lives in RAM until reboot.

## Side-loaded files and packaged upgrades

The published bundled r19 packages (`packages/luci-theme-easywrt-1.1.0-r19.apk`
and `.ipk`) do **not** contain the two watchdog paths. The bundled payload
(`dist/easywrt-files.tar.gz`) and pilot core packages built from the current
tree contain both paths, even when the local build still uses the r19 version.

Tested in disposable offline OpenWrt guests with local r19 to r20 packages
built from the current tree (OpenWrt 25.12.6 APK and 24.10.5 OPKG; no live
router or shared build): old r19 was installed, unowned side-loaded files were
placed at both paths, then the r20 package was installed.

- **OPKG (verified):** the upgrade exits 0 and silently overwrites both
  side-loaded files with the packaged copies. Back up any custom side-loaded
  content first.
- **APK (verified):** the upgrade exits 0, preserves the unowned
  `/etc/init.d/easywrt-nlbwmon-watchdog` and writes the packaged init script to
  `/etc/init.d/easywrt-nlbwmon-watchdog.apk-new`, while silently overwriting
  `/usr/libexec/easywrt-nlbwmon-watchdog`. Post-upgrade activation can then run
  the old init script and fail, leaving the watchdog disabled. Removing the
  package later leaves the old init script in place.
- Exact package-manager behavior may differ on other OpenWrt, APK or OPKG
  versions or options; these results are from the disposable guests above.

### Safe path before upgrading

Stop and disable the side-loaded watchdog, then back up or remove both
side-loaded files before installing a package that ships them. Do not use
force-overwrite flags, and do not expect the installer or updater to delete or
overwrite user files for you:

```sh
/etc/init.d/easywrt-nlbwmon-watchdog stop
/etc/init.d/easywrt-nlbwmon-watchdog disable
# Back up first if you want to keep the side-loaded copies.
rm -f /etc/init.d/easywrt-nlbwmon-watchdog /usr/libexec/easywrt-nlbwmon-watchdog
rm -rf /var/run/easywrt-nlbwmon-watchdog
```

Install the package that ships both files (`easywrt-addon-traffic` in the
modular pilot). Core activation alone does not start the watchdog. After a
successful install, check for an `.apk-new` conflict as described below.
If there is no conflict, enable the packaged watchdog and verify it is running:

```sh
/etc/init.d/easywrt-nlbwmon-watchdog enable
/etc/init.d/easywrt-nlbwmon-watchdog running || /etc/init.d/easywrt-nlbwmon-watchdog start
/etc/init.d/easywrt-nlbwmon-watchdog status
```

If an APK upgrade already left the old init script and an `.apk-new` file,
inspect and back up the old init script, remove it, move the packaged file into
place, and enable/start the service:

```sh
/etc/init.d/easywrt-nlbwmon-watchdog stop 2>/dev/null || :
/etc/init.d/easywrt-nlbwmon-watchdog disable 2>/dev/null || :
rm -f /etc/init.d/easywrt-nlbwmon-watchdog
mv /etc/init.d/easywrt-nlbwmon-watchdog.apk-new /etc/init.d/easywrt-nlbwmon-watchdog
/etc/init.d/easywrt-nlbwmon-watchdog enable
/etc/init.d/easywrt-nlbwmon-watchdog start
```

No package-manager or installer behavior was changed based on these checks.

Host tests: `python3 -m unittest tests.test_nlbwmon_watchdog -v`.
