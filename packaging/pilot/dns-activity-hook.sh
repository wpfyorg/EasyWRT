#!/bin/sh
# Lifecycle hook for the isolated easywrt-addon-dns-activity pilot package.
# Embedded into package scripts with EASYWRT_PILOT_ACTION set.
# Actions: install, upgrade, pre-upgrade, remove, post-remove.
# EASYWRT_ROOT is only for host tests; on a router it is empty.
# Never enables collection and never changes external DNS settings.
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

case "$action" in
    install) reload_luci ;;
    upgrade)
        say 'DNS Activity add-on updated'
        reload_luci
        ;;
    pre-upgrade) : ;;
    remove)
        if [ -x "$init" ]; then
            "$init" stop >/dev/null 2>&1 || :
            "$init" disable >/dev/null 2>&1 || :
        fi
        ;;
    post-remove) reload_luci ;;
    *) say "unknown action: $action"; exit 2 ;;
esac
