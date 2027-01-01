#!/bin/sh
[ -z "${IPKG_INSTROOT:-}" ] || exit 0
[ -x /sbin/uci ] || exit 0
[ ! -x /usr/libexec/easywrt-services ] || /usr/libexec/easywrt-services stop
[ ! -x /etc/init.d/easywrt-backup-recover ] || /etc/init.d/easywrt-backup-recover disable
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
