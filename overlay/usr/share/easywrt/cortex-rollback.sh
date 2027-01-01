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
CONFIRMED="$DIR/confirmed"
APPLIED="$DIR/applied.sha"
CONFLICT="$DIR/conflict"
NOTICE="$DIR/notice"
STATE=/var/run/rpcd/snapshot-files
RUNTIME=/var/run/rpcd
RELOAD=/sbin/reload_config

P_TOKEN=""
P_END=""
P_SID=""
P_CONFIGS=""
P_RPCPID=""
if [ -f "$PENDING" ]; then
	{ IFS= read -r P_TOKEN; IFS= read -r _boot; IFS= read -r P_END; \
	  IFS= read -r _from; IFS= read -r P_SID; IFS= read -r _old; \
	  IFS= read -r P_CONFIGS; IFS= read -r P_RPCPID; } < "$PENDING" 2>/dev/null
fi
[ "$P_TOKEN" = "$TOKEN" ] || exit 0
case "$P_END" in
	''|*[!0-9]*) P_END=$(( $(date +%s) + LIMIT )) ;;
esac
[ -n "$P_CONFIGS" ] || P_CONFIGS=network
CONFIGS=$(printf '%s' "$P_CONFIGS" | tr ',' ' ')

clear_staged() {
	# rpcd may restore the staged delta along with the old config on rollback.
	# Clear it so the page does not show a leftover unsaved change.
	[ -n "$P_SID" ] || P_SID=$(sed -n '5p' "$PENDING" 2>/dev/null)
	[ -n "$P_SID" ] || return 0
	for f in "$RUNTIME"/uci-*/*; do
		[ -s "$f" ] || continue
		ubus call uci revert "{\"ubus_rpc_session\":\"$P_SID\",\"config\":\"${f##*/}\"}" >/dev/null 2>&1
	done
}

cleanup_saved() {
	rm -f "$PENDING" "$PENDING.tmp" "$ARCHIVE" "$ARCHIVE.tmp" "$CONFIRMED" "$CONFLICT" "$APPLIED" "$DIR/attempts" "$DIR/boot-seen"
	rm -rf "$DIR/restore.tmp"
	sync
}

rpcd_pid() {
	set -- $(pidof rpcd 2>/dev/null)
	echo "${1:-}"
}

old_matches() {
	work="$DIR/check.tmp"
	rm -rf "$work"
	mkdir -p "$work" || return 1
	if ! tar -xzf "$ARCHIVE" -C "$work" >/dev/null 2>&1 || [ ! -d "$work/etc/config" ]; then
		rm -rf "$work"
		return 1
	fi
	ok=0
	for c in $CONFIGS; do
		if [ -f "$work/etc/config/$c" ]; then
			cmp -s "$work/etc/config/$c" "$ETC_CONFIG/$c" || { ok=1; break; }
		else
			[ -e "$ETC_CONFIG/$c" ] && { ok=1; break; }
		fi
	done
	rm -rf "$work"
	return $ok
}

config_signature() {
	for c in $CONFIGS; do
		[ -f "$ETC_CONFIG/$c" ] && md5sum "$ETC_CONFIG/$c"
	done
}

record_baseline() {
	: > "$APPLIED.tmp" || return 1
	for c in $CONFIGS; do
		[ -f "$ETC_CONFIG/$c" ] || continue
		md5sum "$ETC_CONFIG/$c" >> "$APPLIED.tmp" || { rm -f "$APPLIED.tmp"; return 1; }
	done
	sync
	mv "$APPLIED.tmp" "$APPLIED" || return 1
	sync
}

confirmed() {
	[ -f "$CONFIRMED" ] && [ "$(sed -n '1p' "$CONFIRMED" 2>/dev/null)" = "$TOKEN" ]
}

stopping=0
trap 'stopping=1' TERM INT HUP

started=0
applied_pid=""
lost=0
applied=0
prev_sig=""
while [ "$stopping" = 0 ] && [ "$(date +%s)" -lt "$P_END" ]; do
	confirmed && { cleanup_saved; exit 0; }
	[ "$(sed -n '1p' "$PENDING" 2>/dev/null)" = "$TOKEN" ] || exit 0
	pid=$(rpcd_pid)
	if [ -n "$pid" ]; then
		if [ -n "$P_RPCPID" ] && [ "$pid" != "$P_RPCPID" ]; then
			lost=1
		fi
		if [ "$started" = 1 ] && [ -n "$applied_pid" ] && [ "$pid" != "$applied_pid" ]; then
			lost=1
		fi
	fi
	if [ "$started" = 0 ] && [ -d "$STATE" ] && [ -n "$pid" ]; then
		started=1
		applied_pid=$pid
	fi
	if [ "$started" = 1 ] && [ "$lost" = 0 ] && [ -d "$STATE" ] && [ -n "$pid" ] && [ "$pid" = "$applied_pid" ]; then
		if [ "$applied" = 0 ]; then
			sig=$(config_signature)
			if [ -n "$sig" ] && [ "$sig" = "$prev_sig" ]; then
				record_baseline && applied=1
			else
				prev_sig=$sig
			fi
		fi
		if [ "$applied" = 1 ] && ! old_matches; then
			record_conflicts "$CONFIGS" "$APPLIED" "$CONFLICT"
		fi
	else
		# rpcd removed its apply state while the same rpcd process stayed
		# alive: it confirmed the change or rolled it back itself.
		if [ "$started" = 1 ] && [ "$lost" = 0 ] && [ ! -d "$STATE" ] && [ -d "$RUNTIME" ] && \
		   [ -n "$applied_pid" ] && [ "$pid" = "$applied_pid" ]; then
			if old_matches; then
				write_conflict_notice "$CONFLICT" "$NOTICE"
				clear_staged
			fi
			cleanup_saved
			exit 0
		fi
	fi
	sleep 1
done

pid=$(rpcd_pid)
confirmed && { cleanup_saved; exit 0; }
if [ "$stopping" = 1 ]; then
	if [ "$started" = 1 ] && [ "$lost" = 0 ] && [ ! -d "$STATE" ] && [ -d "$RUNTIME" ] &&
	   [ -n "$applied_pid" ] && [ "$pid" = "$applied_pid" ]; then
		if old_matches; then
			write_conflict_notice "$CONFLICT" "$NOTICE"
			clear_staged
			cleanup_saved
		fi
	fi
	exit 0
fi

[ -f "$PENDING" ] && [ "$(sed -n '1p' "$PENDING" 2>/dev/null)" = "$TOKEN" ] || exit 0
if [ "$started" = 0 ]; then
	if old_matches; then
		cleanup_saved
		exit 0
	fi
fi
if [ "$lost" = 0 ] && [ ! -d "$STATE" ] && [ -d "$RUNTIME" ] && [ -n "$applied_pid" ] && [ "$pid" = "$applied_pid" ]; then
	if old_matches; then
		write_conflict_notice "$CONFLICT" "$NOTICE"
		clear_staged
	fi
	cleanup_saved
	exit 0
fi

if old_matches; then
	write_conflict_notice "$CONFLICT" "$NOTICE"
	clear_staged
	cleanup_saved
	exit 0
fi
[ "$applied" = 1 ] && ! old_matches && record_conflicts "$CONFIGS" "$APPLIED" "$CONFLICT"

restore_config_archive "$ARCHIVE" "$ETC_CONFIG" "$DIR/restore.tmp" $CONFIGS
rc=$?
if [ "$rc" = 0 ]; then
	[ -x "$RELOAD" ] && "$RELOAD" >/dev/null 2>&1
	clear_staged
	write_conflict_notice "$CONFLICT" "$NOTICE"
	logger -t easywrt-lockout "restored the old settings after rpcd lost the rollback state"
	cleanup_saved
else
	logger -t easywrt-lockout "could not put the old settings back; kept the saved copy"
	rm -rf "$DIR/restore.tmp"
fi
