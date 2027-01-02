#!/bin/sh
[ -z "${IPKG_INSTROOT:-}" ] || exit 0
[ -x /sbin/uci ] || exit 0
[ ! -x /usr/libexec/easywrt-services ] || /usr/libexec/easywrt-services stop
upgrade=0
case "${1:-}" in
    upgrade|pre-upgrade|failed-upgrade|abort-upgrade|reinstall) upgrade=1 ;;
esac
[ "${EASYWRT_PILOT_ACTION:-}" = upgrade ] && upgrade=1
[ "${EASYWRT_PACKAGE_UPGRADE:-}" = 1 ] && upgrade=1
if [ "$upgrade" = 1 ] && [ -e /etc/cortex-rollback/config.tar.gz ]; then
    # Keep the boot hook and its link while a lockout copy is waiting.
    :
else
    if [ -x /etc/init.d/easywrt-lockout-rollback ]; then
        /etc/init.d/easywrt-lockout-rollback disable
    fi
    rm -f /etc/rc.d/S9easywrt-lockout-rollback /etc/rc.d/S09easywrt-lockout-rollback /etc/rc.d/S13easywrt-lockout-rollback
fi
if [ "$upgrade" = 1 ] && [ -e /etc/easywrt-backups/.restore-pending ]; then
    :
elif [ -x /etc/init.d/easywrt-backup-recover ]; then
    /etc/init.d/easywrt-backup-recover disable
fi
rm -f /etc/rc.d/S9easywrt-backup-recover
if [ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ]; then
    previous=$(uci -q get luci.main.easywrt_previous)
    theme=${previous##*/}
    case "$theme" in
        ''|*[!a-zA-Z0-9_-]*|easywrt) previous=/luci-static/bootstrap ;;
        *)
            if [ "$previous" != "/luci-static/$theme" ] ||
               [ ! -s "/www$previous/cascade.css" ] ||
               [ ! -s "/usr/share/ucode/luci/template/themes/$theme/header.ut" ]; then
                previous=/luci-static/bootstrap
            fi ;;
    esac
    uci set "luci.main.mediaurlbase=$previous" || exit 1
fi
uci -q delete luci.main.easywrt_previous
uci -q delete luci.themes.EasyWRT
uci commit luci || exit 1
rm -f /tmp/luci-indexcache.*.json
