#!/bin/sh
# Lifecycle hook for the isolated easywrt-addon-history pilot package.
# Embedded into package scripts with EASYWRT_PILOT_ACTION set.
# Actions: install, upgrade, pre-upgrade, remove, post-remove.
# EASYWRT_ROOT is only for host tests; on a router it is empty.
# Reads existing RRD files only; never touches collectd/rrdtool or their config.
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

case "$action" in
    install) reload_luci ;;
    upgrade)
        say 'History add-on updated'
        reload_luci
        ;;
    pre-upgrade) : ;;
    remove|post-remove) reload_luci ;;
    *) say "unknown action: $action"; exit 2 ;;
esac
