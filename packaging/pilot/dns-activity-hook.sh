#!/bin/sh
# Lifecycle hook for the isolated easywrt-addon-dns-activity pilot package.
# Embedded into package scripts with EASYWRT_PILOT_ACTION set.
# Actions: install, upgrade, pre-upgrade, remove, post-remove.
# EASYWRT_ROOT is only for host tests; on a router it is empty.
# Resume only a previously running opt-in. Never change DNS settings.
# EASYWRT_PILOT_EMBED_LIB
if [ -z "${EASYWRT_PILOT_HOOK_LIB:-}" ]; then
    . "${EASYWRT_PILOT_LIB:-$(dirname "$0")/hook-lib.sh}"
fi
if [ -n "${IPKG_INSTROOT:-}" ]; then
    return 0 2>/dev/null || exit 0
fi

ROOT=${EASYWRT_ROOT:-}
action=${EASYWRT_PILOT_ACTION:-${1:-}}
say() { echo "EasyWRT: $*" >&2; }

init="$ROOT/etc/init.d/easywrt-activity"
dir="$ROOT/etc/easywrt-activity"

case "$action" in
    install)
        if [ ! -L "$dir" ] && [ -f "$dir/resume" ] && [ ! -L "$dir/resume" ]; then
            if [ -f "$dir/enabled" ] && [ ! -L "$dir/enabled" ] &&
               grep -qxE 'adguard|dnsmasq' "$dir/enabled" && cmp -s "$dir/enabled" "$dir/resume"; then
                "$init" enable && "$init" start || say 'Could not resume DNS Activity'
            fi
            rm -f "$dir/resume"
        fi
        reload_luci
        ;;
    upgrade)
        say 'DNS Activity add-on updated'
        reload_luci
        ;;
    pre-upgrade) : ;;
    remove)
        if [ -x "$init" ]; then
            if [ -d "$dir" ] && [ ! -L "$dir" ]; then
                rm -f "$dir/resume"
                if [ -f "$dir/enabled" ] && [ ! -L "$dir/enabled" ] &&
                   "$init" enabled && "$init" running; then
                    cp "$dir/enabled" "$dir/resume" || say 'Could not save DNS Activity state'
                fi
            fi
            "$init" stop >/dev/null 2>&1 || :
            "$init" disable >/dev/null 2>&1 || :
        fi
        ;;
    post-remove) reload_luci ;;
    *) say "unknown action: $action"; exit 2 ;;
esac
