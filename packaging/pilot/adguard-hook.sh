#!/bin/sh
# Lifecycle hook for the isolated easywrt-addon-adguard pilot package.
# Embedded into package scripts with EASYWRT_PILOT_ACTION set.
# Actions: install, upgrade, pre-upgrade, remove, post-remove.
# EASYWRT_ROOT is only for host tests; on a router it is empty.
# Never start, stop, configure or remove the external AdGuard Home daemon.
# Removal is refused while EasyWRT access or an EasyWRT-created account remains.

if [ -n "${IPKG_INSTROOT:-}" ]; then
    return 0 2>/dev/null || exit 0
fi

ROOT=${EASYWRT_ROOT:-}
action=${EASYWRT_PILOT_ACTION:-${1:-}}

say() { echo "EasyWRT: $*" >&2; }

access_dir="$ROOT/etc/easywrt-protection"
access="$access_dir/access.json"
lock="$access_dir/.account-lock"
cfg="$ROOT/etc/adguardhome/adguardhome.yaml"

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

check_removal() {
    if [ -e "$ROOT/etc/easywrt/transactions/adguard.json" ]; then
        say 'cannot remove the AdGuard Home integration: an EasyWRT AdGuard Home operation did not finish.'
        say 'Open Settings -> AdGuard Home, finish or retry the operation, then remove this add-on again.'
        return 1
    fi
    _own_state="$ROOT/etc/easywrt/service-ownership.json"
    if [ -e "$_own_state" ]; then
        if [ ! -f "$_own_state" ] || [ ! -r "$_own_state" ]; then
            say 'cannot remove the AdGuard Home integration: EasyWRT ownership state could not be checked.'
            return 1
        fi
        _own_content=
        IFS= read -r _own_content < "$_own_state" || :
        case "$_own_content" in
            *'"adguard"'*)
                _own_rest=${_own_content#*'"adguard"'}
                _own_mode=${_own_rest#*'"mode"'}
                if [ "$_own_mode" != "$_own_rest" ]; then
                    _own_mode=${_own_mode#*:}
                    _own_mode=${_own_mode#*\"}
                    _own_mode=${_own_mode%%\"*}
                    case "$_own_mode" in
                        managed|connected)
                            say 'cannot remove the AdGuard Home integration while EasyWRT still manages the connection.'
                            say 'Open Settings -> AdGuard Home and use Disconnect or Forget first.'
                            return 1
                            ;;
                    esac
                fi
                ;;
        esac
    fi
    if [ -e "$lock" ] || [ -L "$lock" ]; then
        say 'cannot remove the AdGuard Home integration: an EasyWRT account change did not finish.'
        say 'Check /etc/easywrt-protection/.account-lock and the saved AdGuard Home configuration backup, then retry.'
        return 1
    fi
    if [ -e "$access" ] || [ -L "$access" ]; then
        say 'cannot remove the AdGuard Home integration while EasyWRT access is still configured.'
        say 'Open Settings -> AdGuard Home and disconnect EasyWRT (or forget the saved login), then remove this add-on again.'
        say 'If AdGuard Home is unreachable, start its service and retry. Its service, configuration and DNS settings were not changed.'
        return 1
    fi
    if [ -e "$cfg" ] || [ -L "$cfg" ]; then
        if [ ! -f "$cfg" ] || [ ! -r "$cfg" ]; then
            say 'cannot remove the AdGuard Home integration: the AdGuard Home configuration could not be checked.'
            say 'Check /etc/adguardhome/adguardhome.yaml permissions, then retry.'
            return 1
        fi
        if grep -Eq '^[[:space:]]*- name: easywrt_[0-9a-f][0-9a-f]*[[:space:]]*$' "$cfg"; then
            say 'cannot remove the AdGuard Home integration: an EasyWRT-created AdGuard Home account is still present.'
            say 'Remove that account in AdGuard Home or restore your configuration backup, then remove this add-on again.'
            return 1
        fi
    fi
    return 0
}

case "$action" in
    install) reload_luci ;;
    upgrade)
        say 'AdGuard Home add-on updated'
        reload_luci
        ;;
    pre-upgrade) : ;;
    remove) check_removal || exit 1 ;;
    post-remove) check_removal || exit 1; reload_luci ;;
    *) say "unknown action: $action"; exit 2 ;;
esac
