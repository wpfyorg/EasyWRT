#!/bin/sh
# Lifecycle hook for the isolated easywrt-addon-chanai pilot package.
# Embedded into package scripts with EASYWRT_PILOT_ACTION set.
# Actions: install, upgrade, pre-upgrade, remove, post-remove.
# EASYWRT_ROOT is only for host tests; on a router it is empty.
# Preserves Channel AI config/history and never touches Wi-Fi config itself.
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

init="$ROOT/etc/init.d/cortex-chanai"
config="$ROOT/etc/config/cortex-chanai"
backup="$ROOT/var/run/easywrt/.easywrt-chanai-config"

backup_config() {
    [ -f "$config" ] || return 0
    if [ -L "$backup" ] || ! _easywrt_private_dir; then
        say 'could not preserve Channel AI settings'
        return 0
    fi
    cp "$config" "$backup" 2>/dev/null || say 'could not preserve Channel AI settings'
}

restore_config() {
    [ -f "$backup" ] && [ ! -L "$backup" ] || return 0
    if [ -f "$config" ]; then
        rm -f "$backup" 2>/dev/null || :
        return 0
    fi
    mkdir -p "${config%/*}" 2>/dev/null || :
    tmp="$config.easywrt.$$"
    rm -f "$tmp" 2>/dev/null || :
    if cp "$backup" "$tmp" 2>/dev/null; then
        chmod 644 "$tmp" 2>/dev/null || :
        if mv -f "$tmp" "$config" 2>/dev/null; then
            rm -f "$backup" 2>/dev/null || :
            return 0
        fi
    fi
    rm -f "$tmp" 2>/dev/null || :
    say "could not restore Channel AI settings; backup kept at $backup"
}

activate() {
    mode=$1
    restore_config
    if [ -x "$init" ]; then
        "$init" enable >/dev/null 2>&1 || say 'Channel AI service could not be enabled'
        "$init" restart >/dev/null 2>&1 || say 'Channel AI service not started'
    else
        say 'Channel AI service is missing'
    fi
    [ "$mode" = upgrade ] && say 'Channel AI add-on updated'
    reload_luci
}

remove_addon() {
    backup_config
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
    post-remove) restore_config; reload_luci ;;
    *) say "unknown action: $action"; exit 2 ;;
esac
