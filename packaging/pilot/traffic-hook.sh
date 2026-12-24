#!/bin/sh
# Lifecycle hook for the isolated easywrt-addon-traffic pilot package.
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
say() { echo "EasyWRT: $*" >&2; }

init="$ROOT/etc/init.d/easywrt-nlbwmon-watchdog"
init_new="$init.apk-new"
watchdog="$ROOT/usr/libexec/easywrt-nlbwmon-watchdog"

# APK keeps an unowned side-loaded r21 init script in place and writes the
# packaged copy to <init>.apk-new. We never delete either unknown file. If
# only .apk-new exists it is the packaged copy and can be moved into place.
# If both exist we skip service changes and report how to resolve the collision.
resolve_collision() {
    if [ -e "$init_new" ] || [ -L "$init_new" ]; then
        if [ -e "$init" ] || [ -L "$init" ]; then
            say "watchdog files collide with a side-loaded copy; kept $init and $init_new"
            say "back up and remove the side-loaded init, then move $init_new to $init and enable it"
            return 2
        fi
        if ! mv "$init_new" "$init" 2>/dev/null; then
            say "could not move the packaged watchdog init into place"
            return 2
        fi
        chmod 755 "$init" 2>/dev/null || :
    fi
    return 0
}

activate() {
    mode=$1
    resolve_collision
    if [ "$?" = 2 ]; then
        reload_luci
        return 0
    fi
    if [ -x "$init" ] && [ -x "$watchdog" ]; then
        "$init" enable >/dev/null 2>&1 || say 'nlbwmon watchdog could not be enabled'
        "$init" restart >/dev/null 2>&1 || say 'nlbwmon watchdog not started'
        [ "$mode" = upgrade ] && say 'Traffic add-on updated'
    else
        say 'nlbwmon watchdog files are missing'
    fi
    reload_luci
}

remove_addon() {
    resolve_collision
    if [ "$?" = 2 ]; then
        reload_luci
        return 0
    fi
    if [ -x "$init" ]; then
        "$init" stop >/dev/null 2>&1 || :
        "$init" disable >/dev/null 2>&1 || :
    fi
    reload_luci
}

case "$action" in
    install) activate install ;;
    upgrade) activate upgrade ;;
    pre-upgrade) : ;;
    remove) remove_addon ;;
    post-remove) reload_luci ;;
    *) say "unknown action: $action"; exit 2 ;;
esac
