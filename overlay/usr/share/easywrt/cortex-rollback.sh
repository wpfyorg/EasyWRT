#!/bin/sh
# Puts the saved config back when an apply-and-confirm never got confirmed,
# even if the router restarted while it was waiting.

DIR=/etc/cortex-rollback
PENDING="$DIR/pending"
BACKUP="$DIR/config.tar"

[ -f "$PENDING" ] && [ -f "$BACKUP" ] || exit 0
read -r TOKEN DEADLINE < "$PENDING" || exit 0
[ -n "$DEADLINE" ] || exit 0
[ "$(date +%s)" -ge "$DEADLINE" ] || exit 0

# Give rpcd's own rollback a moment to finish first.
sleep 2
read -r TOKEN2 DEADLINE2 < "$PENDING" 2>/dev/null || exit 0
[ "$TOKEN2" = "$TOKEN" ] && [ "$DEADLINE2" = "$DEADLINE" ] || exit 0

tar -xf "$BACKUP" -C / || exit 1
rm -f "$PENDING" "$BACKUP"
sed -i '/# cortex-lockout$/d' /etc/crontabs/root
/etc/init.d/cron reload 2>/dev/null
/sbin/reload_config >/dev/null 2>&1 || /etc/init.d/network reload
