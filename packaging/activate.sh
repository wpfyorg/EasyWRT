#!/bin/sh
# Offline image builds leave activation to first boot.
[ -z "${IPKG_INSTROOT:-}" ] || exit 0
[ -x /sbin/uci ] || exit 0
defaults=/etc/uci-defaults/99-easywrt
/bin/sh "$defaults" || exit 1
rm -f "$defaults" /tmp/luci-indexcache* /tmp/luci-modulecache/*
/etc/init.d/rpcd reload
