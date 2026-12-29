#!/bin/sh
# Lifecycle hook for the isolated easywrt-wifi pilot package.
# Embedded into package scripts with EASYWRT_PILOT_ACTION set.
# Actions: install, upgrade, pre-upgrade, remove, post-remove.
# EASYWRT_ROOT is only for host tests; on a router it is empty.
# Never modify router wireless settings.
# Removal is refused while a Wi-Fi pause schedule still holds paused interfaces.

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

init="$ROOT/etc/init.d/easywrt-wifi-schedule"
sched="$ROOT/usr/sbin/easywrt-wifi-schedule"
config="$ROOT/etc/config/easywrt-wifi"
crontab_file="$ROOT/etc/crontabs/root"
removing="$ROOT/var/lock/easywrt-wifi.lock.removing"

paused_ifaces() {
    if [ -z "$ROOT" ] && command -v uci >/dev/null 2>&1; then
        [ -f "$config" ] || return 0
        uci -q show easywrt-wifi >/dev/null 2>&1 || return 1
        uci -q get easywrt-wifi.state.paused_ifaces 2>/dev/null || :
        return 0
    fi
    [ -f "$config" ] || return 0
    command -v awk >/dev/null 2>&1 || return 1
    awk -v sq="'" '
        function unquote(s, q) {
            q = substr(s, 1, 1)
            if ((q == sq || q == "\"") && substr(s, length(s), 1) == q)
                return substr(s, 2, length(s) - 2)
            return s
        }
        $1 == "config" {
            in_state = (unquote($2) == "state" && unquote($3) == "state")
            next
        }
        in_state && ($1 == "option" || $1 == "list") && unquote($2) == "paused_ifaces" {
            sub(/^[[:space:]]*[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+/, "")
            sub(/[[:space:]]*$/, "")
            print unquote($0)
        }
    ' "$config" 2>/dev/null
}

check_removal() {
    if [ -e "$config" ] || [ -L "$config" ]; then
        if [ ! -f "$config" ] || [ ! -r "$config" ]; then
            say 'cannot remove the Wi-Fi add-on: Wi-Fi schedule state could not be checked.'
            return 1
        fi
    fi
    if ! _raw_paused=$(paused_ifaces); then
        say 'cannot remove the Wi-Fi add-on: Wi-Fi schedule state could not be checked.'
        return 1
    fi
    _paused=$(printf '%s' "$_raw_paused" | tr -d ' \t\r\n')
    if [ -n "$_paused" ]; then
        say 'cannot remove the Wi-Fi add-on while a Wi-Fi schedule pause is active.'
        say 'Turn off or delete the Wi-Fi pause schedule first so paused Wi-Fi networks resume, then remove this add-on again.'
        return 1
    fi
    return 0
}

remove_cron_tag() {
    if [ -z "$ROOT" ]; then
        if [ ! -f /etc/crontabs/root ] || ! grep -q '# easywrt-wifi-schedule[[:space:]]*$' /etc/crontabs/root; then
            return 0
        fi
        if command -v ucode >/dev/null 2>&1 && [ -r /usr/share/ucode/cortex/common.uc ]; then
            if ! ucode -e 'import { crontab_update } from "cortex.common"; const r = crontab_update(null, "# easywrt-wifi-schedule"); exit(r.ok ? 0 : 1);'; then
                say 'could not update the root crontab for Wi-Fi schedules'
                return 1
            fi
            return 0
        fi
        if ! command -v awk >/dev/null 2>&1 || ! command -v crontab >/dev/null 2>&1; then
            say 'could not update the Wi-Fi schedule: crontab tools are missing'
            return 1
        fi
        lock=/var/lock/cortex-crontab.lock
        mkdir -p /var/lock 2>/dev/null || :
        i=0
        while ! mkdir "$lock" 2>/dev/null; do
            i=$((i + 1))
            if [ "$i" -ge 50 ]; then
                say 'could not lock root crontab for Wi-Fi schedules'
                return 1
            fi
            sleep 1
        done
        tmp=$(mktemp /tmp/easywrt-wifi-cron.XXXXXX) || {
            rmdir "$lock" 2>/dev/null || :
            say 'could not create a temporary file for the Wi-Fi schedule'
            return 1
        }
        rc=0
        if ! awk '!/# easywrt-wifi-schedule[[:space:]]*$/' /etc/crontabs/root > "$tmp" || ! crontab - < "$tmp"; then
            say 'could not update the root crontab for Wi-Fi schedules'
            rc=1
        fi
        rm -f "$tmp"
        rmdir "$lock" 2>/dev/null || :
        return "$rc"
    fi
    if [ ! -f "$crontab_file" ] || ! grep -q '# easywrt-wifi-schedule[[:space:]]*$' "$crontab_file"; then
        return 0
    fi
    tmp=$(mktemp "$crontab_file.easywrt.XXXXXX") || return 1
    if ! awk '!/# easywrt-wifi-schedule[[:space:]]*$/' "$crontab_file" > "$tmp"; then
        rm -f "$tmp"
        say 'could not update the Wi-Fi schedule'
        return 1
    fi
    if cmp -s "$crontab_file" "$tmp"; then
        rm -f "$tmp"
        return 0
    fi
    if ! mv "$tmp" "$crontab_file"; then
        rm -f "$tmp"
        say 'could not update the root crontab for Wi-Fi schedules'
        return 1
    fi
    return 0
}

activate() {
    rm -f "$removing"
    mode=$1
    if [ -x "$init" ]; then
        "$init" enable >/dev/null 2>&1 || say 'Wi-Fi schedule service could not be enabled'
        if [ -x "$sched" ]; then
            "$sched" sync >/dev/null 2>&1 || say 'Wi-Fi schedule crontab could not be updated'
            "$init" start >/dev/null 2>&1 || say 'Wi-Fi schedule service could not be started'
        fi
    fi
    [ "$mode" = upgrade ] && say 'Wi-Fi add-on updated'
    reload_luci
}

remove_addon() {
    # Mark removal while holding the scheduler lock so queued invocations cannot pause an AP.
    if [ -z "$ROOT" ] && [ -x "$sched" ]; then
        ucode -e 'import { acquire_lock } from "cortex.wifischedule"; import { writefile } from "fs";
            const lock = acquire_lock();
            exit(lock && writefile("/var/lock/easywrt-wifi.lock.removing", "1") == 1 ? 0 : 1);' || {
            say 'cannot remove the Wi-Fi add-on while the scheduler is busy'
            return 1
        }
    fi
    if ! check_removal || ! remove_cron_tag; then
        rm -f "$removing"
        return 1
    fi
    if [ -x "$init" ]; then
        "$init" stop >/dev/null 2>&1 || :
        "$init" disable >/dev/null 2>&1 || :
    fi
    reload_luci
    return 0
}

case "$action" in
    install) activate install ;;
    upgrade) activate upgrade ;;
    pre-upgrade) : ;;
    remove) remove_addon ;;
    post-remove) check_removal || exit 1; remove_cron_tag || :; reload_luci ;;
    *) say "unknown action: $action"; exit 2 ;;
esac
