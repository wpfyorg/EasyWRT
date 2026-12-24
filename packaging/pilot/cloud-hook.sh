#!/bin/sh
# Lifecycle hook for the isolated easywrt-addon-cloud pilot package.
# Embedded into package scripts with EASYWRT_PILOT_ACTION set.
# Actions: install, upgrade, pre-upgrade, remove, post-remove.
# EASYWRT_ROOT is only for host tests; on a router it is empty.
# Starts only when an existing non-empty config is present; never creates or
# deletes credentials/settings.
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

init="$ROOT/etc/init.d/easywrt-cloud"
config="$ROOT/etc/easywrt-cloud/config.json"

activate() {
    mode=$1
    if [ -s "$config" ]; then
        if [ -x "$init" ]; then
            "$init" enable >/dev/null 2>&1 || say 'cloud sync service could not be enabled'
            "$init" restart >/dev/null 2>&1 || say 'cloud sync not started'
        else
            say 'cloud sync service is missing'
        fi
    fi
    [ "$mode" = upgrade ] && say 'Cloud add-on updated'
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
