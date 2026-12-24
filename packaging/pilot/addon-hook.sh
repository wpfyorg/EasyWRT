#!/bin/sh
# Lifecycle hook for the isolated easywrt-addon-speedtest pilot package.
# Embedded into package scripts with EASYWRT_PILOT_ACTION set.
# Actions: install, upgrade, pre-upgrade, remove, post-remove.
# EASYWRT_ROOT is only for host tests; on a router it is empty.

if [ -n "${IPKG_INSTROOT:-}" ]; then
    return 0 2>/dev/null || exit 0
fi

ROOT=${EASYWRT_ROOT:-}
action=${EASYWRT_PILOT_ACTION:-${1:-}}

say() { echo "EasyWRT: $*" >&2; }

init="$ROOT/etc/init.d/cortex-speedtest"
speedtest="$ROOT/usr/sbin/cortex-speedtest"
config="$ROOT/etc/config/cortex-speedtest"
run="$ROOT/tmp/cortex-speedtest"
crontab_file="$ROOT/etc/crontabs/root"
backup="$ROOT/var/run/easywrt/.easywrt-speedtest-config"

tools_available() {
    command -v curl >/dev/null 2>&1 && [ -s "$ROOT/usr/lib/ucode/socket.so" ]
}

_reload_file_mtime() {
    stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0
}

_easywrt_private_dir() {
    _epd="$ROOT/var/run/easywrt"
    [ ! -L "$_epd" ] || return 1
    mkdir -p "$_epd" 2>/dev/null || return 1
    chmod 700 "$_epd" 2>/dev/null || :
    return 0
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
                if grep -Eq "\"id\"[[:space:]]*:[[:space:]]*\"$_rl_id\"" "$_rl_job"; then
                    if grep -Eq '"done"[[:space:]]*:[[:space:]]*true' "$_rl_job"; then
                        return 1
                    fi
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
            _rl_dir="$ROOT/var/run/easywrt"
            _rl_marker="$_rl_dir/.easywrt-rpcd-reload"
            _rl_worker="$_rl_dir/.easywrt-rpcd-reload.worker"
            _rl_lock="$ROOT/var/lock/easywrt-addons.lock"
            _easywrt_private_dir || return 0
            [ ! -L "$_rl_marker" ] && [ ! -L "$_rl_worker" ] || return 0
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
            else
                _rl_wpid=$(cat "$_rl_worker/pid" 2>/dev/null || :)
                if [ -z "$_rl_wpid" ] || ! kill -0 "$_rl_wpid" 2>/dev/null; then
                    ( sleep 1
                      while [ -e "$_rl_marker" ] && [ -d "$_rl_worker" ]; do
                          _rl_wpid=$(cat "$_rl_worker/pid" 2>/dev/null || :)
                          if [ -n "$_rl_wpid" ] && kill -0 "$_rl_wpid" 2>/dev/null; then
                              exit 0
                          fi
                          [ -z "$_rl_wpid" ] || break
                          _rl_wm=$(_reload_file_mtime "$_rl_worker")
                          _rl_wn=$(date +%s 2>/dev/null || echo 0)
                          if [ "$_rl_wn" -gt 0 ] && [ $((_rl_wn - _rl_wm)) -gt 60 ]; then
                              break
                          fi
                          sleep 1
                      done
                      [ -e "$_rl_marker" ] && reload_luci
                    ) >/dev/null 2>&1 </dev/null &
                fi
            fi
        fi
    fi
}

remove_cron_tag() {
    if [ -z "$ROOT" ]; then
        if [ ! -f /etc/crontabs/root ] || ! grep -q '# cortex-speedtest[[:space:]]*$' /etc/crontabs/root; then
            return 0
        fi
        if ! command -v ucode >/dev/null 2>&1; then
            say 'could not update the Speed Test schedule: ucode is missing'
            return 1
        fi
        if ! ucode -e 'import { crontab_update } from "cortex.common"; const r = crontab_update(null, "# cortex-speedtest"); exit(r.ok ? 0 : 1);'; then
            say 'could not update the root crontab for the Speed Test schedule'
            return 1
        fi
        return 0
    fi
    if [ ! -f "$crontab_file" ] || ! grep -q '# cortex-speedtest[[:space:]]*$' "$crontab_file"; then
        return 0
    fi
    tmp="$crontab_file.easywrt.$$"
    if ! awk '!/# cortex-speedtest[[:space:]]*$/' "$crontab_file" > "$tmp"; then
        rm -f "$tmp"
        say 'could not update the Speed Test schedule'
        return 1
    fi
    if cmp -s "$crontab_file" "$tmp"; then
        rm -f "$tmp"
        return 0
    fi
    if ! mv "$tmp" "$crontab_file"; then
        rm -f "$tmp"
        say 'could not update the root crontab for the Speed Test schedule'
        return 1
    fi
    return 0
}

pid_alive() {
    pid=$1
    case "$pid" in ''|*[!0-9]*) return 1 ;; esac
    [ "$pid" -gt 0 ] 2>/dev/null || return 1
    [ -d "$ROOT/proc/$pid" ]
}

is_speedtest_pid() {
    pid=$1
    case "$pid" in ''|*[!0-9]*) return 1 ;; esac
    [ -r "$ROOT/proc/$pid/cmdline" ] || return 1
    tr '\0' '\n' < "$ROOT/proc/$pid/cmdline" 2>/dev/null | grep -Eq '(^|/)cortex-speedtest$' || return 1
    tr '\0' '\n' < "$ROOT/proc/$pid/cmdline" 2>/dev/null | grep -qx 'run'
}

cancel_active_test() {
    [ -d "$run" ] || return 0
    pid=$(cat "$run/pid" 2>/dev/null || true)
    if pid_alive "$pid" && is_speedtest_pid "$pid"; then
        mkdir -p "$run" 2>/dev/null || :
        : > "$run/cancel" 2>/dev/null || :
        i=0
        while [ "$i" -lt 5 ] && pid_alive "$pid" && is_speedtest_pid "$pid"; do
            sleep 1 2>/dev/null || :
            i=$((i + 1))
        done
        if pid_alive "$pid" && is_speedtest_pid "$pid"; then
            kill "$pid" 2>/dev/null || :
            i=0
            while [ "$i" -lt 5 ] && pid_alive "$pid" && is_speedtest_pid "$pid"; do
                sleep 1 2>/dev/null || :
                i=$((i + 1))
            done
        fi
    else
        rm -f "$run/cancel" 2>/dev/null || :
    fi
}

restore_backup_if_needed() {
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
    say "could not restore Speed Test settings; backup kept at $backup"
    return 1
}

activate() {
    mode=$1
    status=0
    restore_backup_if_needed || status=1
    if tools_available; then
        if [ -x "$init" ]; then
            "$init" enable >/dev/null 2>&1 || say 'Speed Test service could not be enabled'
        fi
        if [ -x "$speedtest" ]; then
            if ! "$speedtest" cron >/dev/null 2>&1; then
                say 'Speed Test schedule could not be updated'
            fi
        else
            say 'Speed Test helper is missing'
        fi
        [ "$mode" = upgrade ] && say 'Speed Test add-on updated'
    else
        say 'Speed Test unavailable: needs curl and the ucode socket module'
        if [ -x "$init" ]; then
            "$init" disable >/dev/null 2>&1 || :
        fi
        remove_cron_tag || status=1
    fi
    reload_luci
    return "$status"
}

remove_addon() {
    status=0
    if [ -f "$config" ]; then
        if [ -L "$backup" ] || ! _easywrt_private_dir; then
            say 'could not preserve Speed Test settings'
        else
            cp "$config" "$backup" 2>/dev/null || say 'could not preserve Speed Test settings'
        fi
    fi
    cancel_active_test
    if [ -x "$init" ]; then
        "$init" stop >/dev/null 2>&1 || :
        "$init" disable >/dev/null 2>&1 || :
    fi
    remove_cron_tag || status=1
    return "$status"
}

post_remove() {
    status=0
    restore_backup_if_needed || status=1
    reload_luci
    return "$status"
}

case "$action" in
    install) activate install ;;
    upgrade) activate upgrade ;;
    pre-upgrade) : ;;
    remove) remove_addon ;;
    post-remove) post_remove ;;
    *) say "unknown action: $action"; exit 2 ;;
esac
