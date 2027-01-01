#!/bin/sh
# Started detached by the panel before an apply with rollback. Allows boot
# to restore the saved copy if the router restarts before confirmation, and
# puts the old settings back itself if rpcd loses its rollback state.

. /usr/share/easywrt/cortex-restore-config.sh

TOKEN=$1
LIMIT=${2:-90}
DIR=/etc/cortex-rollback
ETC_CONFIG=/etc/config
ARCHIVE="$DIR/config.tar.gz"
PENDING="$DIR/pending"
STATE=/var/run/rpcd/snapshot-files
RUNTIME=/var/run/rpcd
RELOAD=/sbin/reload_config

clear_staged() {
	# rpcd may restore the staged delta along with the old config on rollback.
	# Clear it so the page does not show a leftover unsaved change.
	sid=$(sed -n '5p' "$PENDING" 2>/dev/null)
	[ -n "$sid" ] || return 0
	for f in "$RUNTIME"/uci-*/*; do
		[ -s "$f" ] || continue
		ubus call uci revert "{\"ubus_rpc_session\":\"$sid\",\"config\":\"${f##*/}\"}" >/dev/null 2>&1
	done
}

cleanup() {
	cur=$(sed -n '1p' "$PENDING" 2>/dev/null)
	if [ ! -f "$PENDING" ] || [ "$cur" = "$TOKEN" ]; then
		rm -f "$ARCHIVE" "$PENDING" "$ARCHIVE.tmp" "$PENDING.tmp"
	fi
	rm -rf "$DIR/restore.tmp"
}

rpcd_pid() {
	set -- $(pidof rpcd 2>/dev/null)
	echo "${1:-}"
}

P_TOKEN=""
P_END=""
if [ -f "$PENDING" ]; then
	{ IFS= read -r P_TOKEN; IFS= read -r _boot; IFS= read -r P_END; } < "$PENDING" 2>/dev/null
fi
[ "$P_TOKEN" = "$TOKEN" ] || exit 0
case "$P_END" in
	''|*[!0-9]*) P_END=$(( $(date +%s) + LIMIT )) ;;
esac

stopping=0
trap 'stopping=1' TERM INT HUP

started=0
applied_pid=""
lost=0
while [ "$stopping" = 0 ] && [ "$(date +%s)" -lt "$P_END" ]; do
	[ "$(sed -n '1p' "$PENDING" 2>/dev/null)" = "$TOKEN" ] || exit 0
	pid=$(rpcd_pid)
	if [ "$started" = 0 ] && [ -d "$STATE" ] && [ -n "$pid" ]; then
		started=1
		applied_pid=$pid
	fi
	if [ "$started" = 1 ]; then
		if [ -n "$applied_pid" ] && [ "$pid" != "$applied_pid" ]; then
			lost=1
		fi
		# rpcd removed its apply state while the same rpcd process stayed
		# alive: it confirmed the change or rolled it back itself.
		if [ "$lost" = 0 ] && [ ! -d "$STATE" ] && [ -d "$RUNTIME" ]; then
			clear_staged
			cleanup
			exit 0
		fi
	fi
	sleep 1
done

pid=$(rpcd_pid)
if [ "$stopping" = 1 ]; then
	if [ "$started" = 1 ] && [ "$lost" = 0 ] && [ ! -d "$STATE" ] && [ -d "$RUNTIME" ] &&
	   [ -n "$applied_pid" ] && [ "$pid" = "$applied_pid" ]; then
		cleanup
	fi
	exit 0
fi

[ -f "$PENDING" ] && [ "$(sed -n '1p' "$PENDING" 2>/dev/null)" = "$TOKEN" ] || exit 0
if [ "$started" = 0 ]; then
	cleanup
	exit 0
fi
if [ "$lost" = 0 ] && [ ! -d "$STATE" ] && [ -d "$RUNTIME" ] && [ -n "$applied_pid" ] && [ "$pid" = "$applied_pid" ]; then
	cleanup
	exit 0
fi

restore_config_archive "$ARCHIVE" "$ETC_CONFIG" "$DIR/restore.tmp"
rc=$?
if [ "$rc" = 0 ]; then
	[ -x "$RELOAD" ] && "$RELOAD" >/dev/null 2>&1
	clear_staged
	logger -t easywrt-lockout "restored the old settings after rpcd lost the rollback state"
	cleanup
elif [ "$rc" = 2 ]; then
	logger -t easywrt-lockout "saved settings could not be read; left the current settings alone"
	cleanup
else
	logger -t easywrt-lockout "could not put the old settings back; kept the saved copy"
	rm -rf "$DIR/restore.tmp"
fi
