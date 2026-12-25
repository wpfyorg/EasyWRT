#!/bin/sh
# Lifecycle hook for the isolated easywrt-addon-analytics pilot package.
# Embedded into package scripts with EASYWRT_PILOT_ACTION set.
# Actions: install, upgrade, pre-upgrade, remove, post-remove.
# EASYWRT_ROOT is only for host tests; on a router it is empty.
# Never enables collection without an existing opt-in marker and keeps
# /etc/easywrt-analytics state on removal.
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

init="$ROOT/etc/init.d/easywrt-analytics"
dir="$ROOT/etc/easywrt-analytics"

opted_in() {
    for marker in "$dir/events.enabled" "$dir/regions.enabled"; do
        [ -f "$marker" ] && [ ! -L "$marker" ] && return 0
    done
    return 1
}

activate() {
    mode=$1
    if opted_in && [ -x "$init" ]; then
        "$init" enable >/dev/null 2>&1 || say 'analytics service could not be enabled'
        "$init" restart >/dev/null 2>&1 || say 'analytics service not started'
    fi
    [ "$mode" = upgrade ] && say 'Analytics add-on updated'
    reload_luci
}

remove_addon() {
    if [ -x "$init" ]; then
        "$init" stop >/dev/null 2>&1 || :
        "$init" disable >/dev/null 2>&1 || :
    fi
}

case "$action" in
    install) activate install ;;
    upgrade) activate upgrade ;;
    pre-upgrade) : ;;
    remove) remove_addon ;;
    post-remove) reload_luci ;;
    *) say "unknown action: $action"; exit 2 ;;
esac
