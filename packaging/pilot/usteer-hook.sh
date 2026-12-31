#!/bin/sh
# Lifecycle hook for the isolated easywrt-addon-usteer pilot package.
# Embedded into package scripts with EASYWRT_PILOT_ACTION set.
# Actions: install, upgrade, pre-upgrade, remove, post-remove.
# EASYWRT_ROOT is only for host tests; on a router it is empty.
# This package only owns the panel integration: it never enables, starts,
# stops, disables or deletes an existing uSteer service or configuration.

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

check_removal() {
    state="$ROOT/etc/easywrt/service-ownership.json"
    mode=
    if [ -e "$state" ]; then
        if [ ! -f "$state" ] || [ ! -r "$state" ]; then
            say 'cannot remove the uSteer add-on: EasyWRT ownership state could not be checked.'
            return 1
        fi
        content=
        IFS= read -r content < "$state" || :
        case "$content" in
            *'"usteer"'*)
                rest=${content#*'"usteer"'}
                mode=${rest#*'"mode"'}
                if [ "$mode" != "$rest" ]; then
                    mode=${mode#*:}
                    mode=${mode#*\"}
                    mode=${mode%%\"*}
                fi
                ;;
        esac
    fi
    tx="$ROOT/etc/easywrt/transactions/usteer.json"
    if [ -e "$tx" ]; then
        finished=0
        if [ -f "$tx" ] && [ -r "$tx" ]; then
            # The router writes this record with spaces around its keys and values.
            compact=
            while IFS= read -r line || [ -n "$line" ]; do
                set -f
                for word in $line; do compact="$compact$word"; done
                set +f
            done < "$tx"
            # A record cut short by a power loss is not a finished one.
            case "$compact" in '{'*'}') ;; *) compact= ;; esac
            case "$compact" in
                *'"action":"removed"'*|*'"completed":true'*) finished=1 ;;
                *'"completed":false'*|*'"rollback":"'*|*'"rollback":{'*) ;;
                *'"action":"import"'*|*'"action":"install"'*|*'"action":"reinstall"'*|*'"action":"configure"'*)
                    case "$compact" in
                        *'"snapshot"'*'"owned"'*|*'"owned"'*'"snapshot"'*)
                            [ "$mode" = managed ] && finished=1
                            ;;
                    esac
                    ;;
            esac
        fi
        if [ "$finished" -ne 1 ]; then
            say 'cannot remove the uSteer add-on: an EasyWRT uSteer operation did not finish.'
            say 'Open Settings > Wi-Fi Optimization, finish or retry the operation, then remove this add-on again.'
            return 1
        fi
    fi
    case "$mode" in
        managed|connected)
            say 'cannot remove the uSteer add-on while EasyWRT still manages the connection.'
            if [ "$mode" = managed ]; then
                say 'Open Settings > Wi-Fi Optimization, choose Remove, then remove this add-on. If EasyWRT imported your existing uSteer setup, Remove restores your own settings and keeps them.'
            else
                say 'Open Settings > Wi-Fi Optimization, choose Disconnect, then remove this add-on.'
            fi
            return 1
            ;;
    esac
    return 0
}

case "$action" in
    install) reload_luci ;;
    upgrade)
        say 'uSteer add-on updated'
        reload_luci
        ;;
    pre-upgrade) : ;;
    remove) check_removal || exit 1; reload_luci ;;
    post-remove) check_removal || exit 1; reload_luci ;;
    *) say "unknown action: $action"; exit 2 ;;
esac
