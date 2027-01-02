#!/bin/sh
# Isolated opt-in pilot activation with a positive fresh-install marker.
# EASYWRT_PILOT_ACTION=install|upgrade|reinstall|restore (or $1)
# EASYWRT_PILOT_EVIDENCE=fresh is caller-attested clean-state evidence.
# EASYWRT_ROOT is only for host tests; on a router it is empty.

[ -z "${IPKG_INSTROOT:-}" ] || { return 0 2>/dev/null || exit 0; }

ROOT=${EASYWRT_ROOT:-}
action=${EASYWRT_PILOT_ACTION:-${1:-}}
evidence=${EASYWRT_PILOT_EVIDENCE:-}

say() { echo "EasyWRT: $*" >&2; }

case "$action" in
    install|upgrade|reinstall|restore) ;;
    *) say "unknown action: $action"; exit 2 ;;
esac

# Match the existing activation guard; offline roots do not activate.
[ -x "$ROOT/sbin/uci" ] || exit 0

migrate="$ROOT/etc/uci-defaults/97-easywrt-menu-acl"
if [ -f "$migrate" ]; then
    /bin/sh "$migrate" || exit 1
    rm -f "$migrate"
fi
defaults="$ROOT/etc/uci-defaults/99-easywrt"
defaults_ran=0
if [ -f "$defaults" ]; then
    /bin/sh "$defaults" || exit 1
    defaults_ran=1
fi
rm -f "$defaults" "$ROOT"/tmp/luci-indexcache* "$ROOT"/tmp/luci-modulecache/*
if [ -x "$ROOT/etc/init.d/rpcd" ]; then
    "$ROOT/etc/init.d/rpcd" reload
fi
if [ -x "$ROOT/etc/init.d/ucitrack" ]; then
    "$ROOT/etc/init.d/ucitrack" reload 2>/dev/null || :
fi

# Older versions had no stop link. An upgrade keeps the old links, so renew them.
live="$ROOT/etc/init.d/cortex-live"
if [ -x "$live" ] && "$live" enabled; then
    "$live" enable || say 'live traffic service links could not be renewed'
fi

config="$ROOT/etc/config/easywrt"

has_onboarding() {
    [ -f "$config" ] || return 1
    awk '
        /^[ \t]*#/ { next }
        /^[ \t]*config[ \t]+onboarding([ \t]|$)/ { found=1 }
        /^[ \t]*config[ \t]+[^ \t]+[ \t]+('\''onboarding'\''|"onboarding"|onboarding)([ \t]|$)/ { found=1 }
        END { exit(found ? 0 : 1) }
    ' "$config"
}

mark_pending() {
    [ "$action" = install ] && [ "$evidence" = fresh ] || return 0
    [ "$defaults_ran" = 1 ] || return 0
    [ -f "$config" ] || return 0
    has_onboarding && return 0

    tmp="$config.easywrt.$$"
    if ! cp -p "$config" "$tmp" 2>/dev/null; then
        rm -f "$tmp" 2>/dev/null || :
        say 'could not record first-run setup'
        return 0
    fi
    if ! awk '
        { print }
        END {
            print ""
            print "config onboarding '\''onboarding'\''"
            print "\toption state '\''pending'\''"
        }
    ' "$config" > "$tmp" 2>/dev/null; then
        rm -f "$tmp" 2>/dev/null || :
        say 'could not record first-run setup'
        return 0
    fi
    if ! mv "$tmp" "$config" 2>/dev/null; then
        rm -f "$tmp" 2>/dev/null || :
        say 'could not record first-run setup'
        return 0
    fi
}

mark_pending
