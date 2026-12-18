#!/bin/sh
[ -z "${IPKG_INSTROOT:-}" ] || exit 0
[ -x /sbin/uci ] || exit 0
if [ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ]; then
    uci set luci.main.mediaurlbase=/luci-static/bootstrap || exit 1
fi
uci -q delete luci.themes.EasyWRT
uci commit luci || exit 1
rm -f /tmp/luci-indexcache.*.json
