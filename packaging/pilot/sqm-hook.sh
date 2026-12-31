#!/bin/sh
# Lifecycle hook for the isolated easywrt-addon-sqm pilot package.
# Embedded into package scripts with EASYWRT_PILOT_ACTION set.
# Actions: install, upgrade, pre-upgrade, remove, post-remove.
# EASYWRT_ROOT is only for host tests; on a router it is empty.
# EASYWRT_PILOT_EMBED_LIB
if [ -z "${EASYWRT_PILOT_HOOK_LIB:-}" ]; then
    . "${EASYWRT_PILOT_LIB:-$(dirname "$0")/hook-lib.sh}"
fi
if [ -n "${IPKG_INSTROOT:-}" ]; then
    return 0 2>/dev/null || exit 0
fi

ROOT=${EASYWRT_ROOT:-}
action=${EASYWRT_PILOT_ACTION:-${1:-}}
INIT="$ROOT/etc/init.d/easywrt-cake-autorate"
CONF_DIR="$ROOT/etc/easywrt-cake-autorate"
say() { echo "EasyWRT: $*" >&2; }

remove_generated() {
    for f in "$CONF_DIR"/config.ew_*.sh; do
        [ -f "$f" ] && rm -f "$f"
    done
}

case "$action" in
    install) reload_luci ;;
    upgrade)
        if [ -x "$INIT" ]; then
            "$INIT" enabled >/dev/null 2>&1 && "$INIT" restart >/dev/null 2>&1 || :
        fi
        say 'SQM add-on updated'
        reload_luci
        ;;
    pre-upgrade) : ;;
    remove|post-remove)
        if [ -x "$INIT" ]; then
            "$INIT" stop >/dev/null 2>&1 || :
            "$INIT" disable >/dev/null 2>&1 || :
        fi
        remove_generated
        if [ -x "$ROOT/etc/init.d/sqm" ]; then
            "$ROOT/etc/init.d/sqm" restart >/dev/null 2>&1 || :
        fi
        reload_luci
        ;;
    *) say "unknown action: $action"; exit 2 ;;
esac
