#!/bin/sh
# Lifecycle hook for the isolated easywrt-multiap pilot package.
# Embedded into package scripts with EASYWRT_PILOT_ACTION set.
# Actions: install, upgrade, pre-upgrade, remove, post-remove.
# EASYWRT_ROOT is only for host tests; on a router it is empty.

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

_reload_file_mtime() {
    stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0
}

_reload_pid_alive() {
    _rl_pid=$1
    case "$_rl_pid" in ''|*[!0-9]*) return 1 ;; esac
    [ "$_rl_pid" -gt 0 ] 2>/dev/null || return 1
    [ -d "$ROOT/proc" ] || return 0
    [ -d "$ROOT/proc/$_rl_pid" ]
}

_reload_lock_busy() {
    _rl_lock=$1
    [ -e "$_rl_lock" ] || return 1
    _rl_now=$(date +%s 2>/dev/null || echo 0)
    _rl_owner=$(cat "$_rl_lock/owner" 2>/dev/null || :)
    case "$_rl_owner" in
        addon:*)
            _rl_pid=${_rl_owner#addon:}
            _rl_pid=${_rl_pid%%:*}
            _reload_pid_alive "$_rl_pid" && return 0
            return 1
            ;;
        job:*)
            _rl_id=${_rl_owner#job:}
            _rl_job="$ROOT/tmp/easywrt-update/job.json"
            if [ -f "$_rl_job" ]; then
                if grep -Eq '"done"[[:space:]]*:[[:space:]]*true' "$_rl_job"; then
                    return 1
                fi
                if grep -Eq "\"id\"[[:space:]]*:[[:space:]]*\"$_rl_id\"" "$_rl_job"; then
                    _rl_pid=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$_rl_job" | head -n 1)
                    if [ -n "$_rl_pid" ]; then
                        _reload_pid_alive "$_rl_pid" && return 0
                        return 1
                    fi
                fi
            fi
            _rl_m=$(_reload_file_mtime "$_rl_lock/owner")
            [ "$_rl_now" -gt 0 ] && [ $((_rl_now - _rl_m)) -gt 10 ] && return 1
            return 0
            ;;
    esac
    _rl_m=$(_reload_file_mtime "$_rl_lock")
    [ "$_rl_now" -gt 0 ] && [ $((_rl_now - _rl_m)) -gt 10 ] && return 1
    return 0
}

reload_luci() {
    rm -f "$ROOT"/tmp/luci-indexcache* 2>/dev/null || :
    rm -rf "$ROOT"/tmp/luci-modulecache/* 2>/dev/null || :
    if [ -x "$ROOT/etc/init.d/rpcd" ]; then
        if [ -n "${ROOT:-}" ] && [ -z "${EASYWRT_RPCD_DEFER:-}" ]; then
            "$ROOT/etc/init.d/rpcd" reload >/dev/null 2>&1 || :
        else
            _rl_marker="$ROOT/tmp/.easywrt-rpcd-reload"
            _rl_worker="$ROOT/tmp/.easywrt-rpcd-reload.worker"
            _rl_lock="$ROOT/var/lock/easywrt-addons.lock"
            : > "$_rl_marker"
            if [ -d "$_rl_worker" ]; then
                _rl_wpid=$(cat "$_rl_worker/pid" 2>/dev/null || :)
                if [ -n "$_rl_wpid" ]; then
                    if ! kill -0 "$_rl_wpid" 2>/dev/null; then
                        rm -rf "$_rl_worker" 2>/dev/null || :
                    fi
                else
                    _rl_wm=$(_reload_file_mtime "$_rl_worker")
                    _rl_wn=$(date +%s 2>/dev/null || echo 0)
                    if [ "$_rl_wn" -gt 0 ] && [ $((_rl_wn - _rl_wm)) -gt 60 ]; then
                        rm -rf "$_rl_worker" 2>/dev/null || :
                    fi
                fi
            fi
            if mkdir "$_rl_worker" 2>/dev/null; then
                ( while :; do
                    while [ -e "$_rl_marker" ]; do
                        sleep 1
                        if _reload_lock_busy "$_rl_lock"; then continue; fi
                        rm -f "$_rl_marker"
                        sleep 1
                        if [ -e "$_rl_marker" ] || _reload_lock_busy "$_rl_lock"; then
                            : > "$_rl_marker"
                            continue
                        fi
                        "$ROOT/etc/init.d/rpcd" reload >/dev/null 2>&1 || :
                    done
                    _rl_wpid=$(cat "$_rl_worker/pid" 2>/dev/null || :)
                    rm -rf "$_rl_worker" 2>/dev/null || :
                    if [ -e "$_rl_marker" ]; then
                        if mkdir "$_rl_worker" 2>/dev/null; then
                            [ -n "$_rl_wpid" ] &&
                                printf '%s\n' "$_rl_wpid" > "$_rl_worker/pid" 2>/dev/null || :
                            continue
                        fi
                    fi
                    exit 0
                  done ) >/dev/null 2>&1 </dev/null &
                echo $! > "$_rl_worker/pid" 2>/dev/null || :
            fi
        fi
    fi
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
