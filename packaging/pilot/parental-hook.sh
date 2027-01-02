#!/bin/sh
# Keep profiles on removal. Installation alone never enables access rules.
# EASYWRT_PILOT_EMBED_LIB
if [ -z "${EASYWRT_PILOT_HOOK_LIB:-}" ]; then
    . "${EASYWRT_PILOT_LIB:-$(dirname "$0")/hook-lib.sh}"
fi
if [ -n "${IPKG_INSTROOT:-}" ]; then
    return 0 2>/dev/null || exit 0
fi

ROOT=${EASYWRT_ROOT:-}
init="$ROOT/etc/init.d/easywrt-parental"
case "${EASYWRT_PILOT_ACTION:-${1:-}}" in
    post-remove) reload_luci ;;
    pre-upgrade) : ;;
    # OPKG also calls postinst configure on upgrade. Never enable a retained profile.
    install|upgrade)
        rm -f "$ROOT/etc/easywrt-parental/dns-removed"
        if [ -x "$init" ] && "$init" enabled; then
            # A package script that fails makes the whole install look failed.
            "$init" reload ||
                echo "EasyWRT: Parental Controls rules could not be applied. Open Parental Controls to see why." >&2
        elif [ -x "$ROOT/usr/libexec/easywrt-parental" ]; then
            if ! "$ROOT/usr/libexec/easywrt-parental" reconcile >/dev/null 2>&1; then
                echo "EasyWRT: Parental controls could not be imported. Open Parental Controls to fix it or start with new rules." >&2
            fi
        fi
        reload_luci
        exit 0
        ;;
    remove)
        rc=0
        if [ -x "$init" ]; then
            "$ROOT/usr/libexec/easywrt-parental" stop >/dev/null && "$init" disable || rc=1
        fi
        if [ -x "$ROOT/usr/libexec/easywrt-parental" ]; then
            "$ROOT/usr/libexec/easywrt-parental" dns-cleanup >/dev/null 2>&1 ||
                echo "EasyWRT: AdGuard Home could not be reached. Delete its clients named easywrt-parental:* by hand, or reinstall this add-on and remove it again." >&2
        fi
        # apk removes the package anyway; if it stays installed, let the DNS sync run again
        [ "$rc" -eq 0 ] || rm -f "$ROOT/etc/easywrt-parental/dns-removed"
        exit "$rc"
        ;;
    *) echo "EasyWRT: unknown action" >&2; exit 2 ;;
esac
