#!/bin/sh
[ -z "${IPKG_INSTROOT:-}" ] || exit 0
rm -f /tmp/luci-indexcache* /tmp/luci-modulecache/*
[ ! -x /etc/init.d/rpcd ] || /etc/init.d/rpcd reload
