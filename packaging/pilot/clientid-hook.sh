#!/bin/sh
# Lifecycle hook for the isolated easywrt-addon-clientid pilot package.
# Embedded into package scripts with EASYWRT_PILOT_ACTION set.
# Actions: install, upgrade, pre-upgrade, remove, post-remove.
# EASYWRT_ROOT is only for host tests; on a router it is empty.
# Preserves client identity cache/history and all user files.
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

init="$ROOT/etc/init.d/cortex-clientid"

activate() {
    mode=$1
    if [ -x "$init" ]; then
        "$init" enable >/dev/null 2>&1 || say 'client identification service could not be enabled'
        "$init" restart >/dev/null 2>&1 || say 'client identification service not started'
    else
        say 'client identification service is missing'
    fi
    [ "$mode" = upgrade ] && say 'Client identification add-on updated'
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
