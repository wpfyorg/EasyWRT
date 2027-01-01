#!/bin/sh
# Started detached by the panel before an apply with rollback. Removes the
# saved config once rpcd's own rollback window has ended (confirmed or
# rolled back), or if the apply never started. Boot restores the copy if the
# router restarts before this runs.

trap 'exit 0' TERM INT HUP

TOKEN=$1
LIMIT=${2:-90}
DIR=/etc/cortex-rollback
ARCHIVE="$DIR/config.tar.gz"
PENDING="$DIR/pending"
STATE=/var/run/rpcd/snapshot-files

start=$(date +%s)
end=$((start + LIMIT + 30))
started=0
i=0
while [ "$i" -lt 20 ]; do
	if [ -d "$STATE" ]; then
		started=1
		break
	fi
	sleep 1
	i=$((i + 1))
done

if [ "$started" = 1 ]; then
	while [ -d "$STATE" ] && [ "$(date +%s)" -lt "$end" ]; do sleep 1; done
fi

# rpcd is still running after confirm, timeout or rollback. During a reboot
# its runtime directory disappears; leave the saved copy for boot to restore.
[ -d /var/run/rpcd ] || exit 0
[ -f "$PENDING" ] && [ "$(cat "$PENDING" 2>/dev/null)" = "$TOKEN" ] || exit 0
rm -f "$ARCHIVE" "$PENDING" "$ARCHIVE.tmp" "$PENDING.tmp"
