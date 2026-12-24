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
    if [ -e "$ROOT/etc/easywrt/transactions/usteer.json" ]; then
        say 'cannot remove the uSteer add-on: an EasyWRT uSteer operation did not finish.'
        say 'Open Settings -> Wi-Fi Optimization, finish or retry the operation, then remove this add-on again.'
        return 1
    fi
    state="$ROOT/etc/easywrt/service-ownership.json"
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
                    case "$mode" in
                        managed|connected)
                            say 'cannot remove the uSteer add-on while EasyWRT still manages the connection.'
                            say 'Open Settings -> Wi-Fi Optimization and use Remove or Disconnect first.'
                            return 1
                            ;;
                    esac
                fi
                ;;
        esac
    fi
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
