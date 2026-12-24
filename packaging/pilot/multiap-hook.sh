#!/bin/sh
# Lifecycle hook for the isolated easywrt-multiap pilot package.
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

init="$ROOT/etc/init.d/easywrt-aps"
poll="$ROOT/usr/libexec/easywrt-ap-poll"
base="$ROOT/etc/easywrt-aps"
cache="$ROOT/tmp/easywrt-aps"

enrolled() {
    for dir in "$base"/*; do
        [ -d "$dir" ] && [ ! -L "$dir" ] || continue
        id=${dir##*/}
        [ "${#id}" = 12 ] || continue
        case $id in *[!0-9a-f]*) continue ;; esac
        [ ! -L "$dir/enabled" ] && [ -f "$dir/enabled" ] && return 0
    done
    return 1
}

poll_disabled() {
    [ -e "$base/poll-disabled" ] || [ -L "$base/poll-disabled" ]
}

tools_available() {
    [ -x "$init" ] && [ -x "$poll" ] &&
        [ -x "$ROOT/usr/bin/ssh" ] && [ -x "$ROOT/usr/bin/ssh-keygen" ]
}

activate() {
    mode=$1
    status=0
    if tools_available; then
        if poll_disabled || ! enrolled; then
            "$init" stop >/dev/null 2>&1 || :
            EASYWRT_APS_AUTO=1 "$init" disable >/dev/null 2>&1 || :
        else
            EASYWRT_APS_AUTO=1 "$init" enable >/dev/null 2>&1 || { say 'Multi AP service could not be enabled'; status=1; }
            "$init" restart >/dev/null 2>&1 || say 'Multi AP polling not started'
        fi
        [ "$mode" = upgrade ] && say 'Multi AP add-on updated'
    else
        say 'Multi AP unavailable: needs OpenSSH client, ssh-keygen and the AP poll helper'
        if [ -x "$init" ]; then
            "$init" stop >/dev/null 2>&1 || :
            EASYWRT_APS_AUTO=1 "$init" disable >/dev/null 2>&1 || :
        fi
    fi
    reload_luci
    return "$status"
}

remove_addon() {
    if [ -x "$init" ]; then
        "$init" stop >/dev/null 2>&1 || :
        EASYWRT_APS_AUTO=1 "$init" disable >/dev/null 2>&1 || :
    fi
    return 0
}

post_remove() {
    reload_luci
}

case "$action" in
    pre-install|pre-upgrade) : ;;
    install) activate install ;;
    upgrade) activate upgrade ;;
    remove) remove_addon ;;
    post-remove) post_remove ;;
    *) say "unknown action: $action"; exit 2 ;;
esac
