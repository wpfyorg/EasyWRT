#!/bin/sh
[ -z "${IPKG_INSTROOT:-}" ] || exit 0
rm -f /tmp/luci-indexcache* /tmp/luci-modulecache/*
rm -rf /etc/cortex-rollback
rm -f /etc/rc.d/S9easywrt-lockout-rollback /etc/rc.d/S09easywrt-lockout-rollback /etc/rc.d/S13easywrt-lockout-rollback /etc/rc.d/K09easywrt-lockout-rollback /etc/rc.d/K13easywrt-lockout-rollback
[ ! -x /etc/init.d/rpcd ] || /etc/init.d/rpcd reload
[ ! -x /etc/init.d/ucitrack ] || /etc/init.d/ucitrack reload 2>/dev/null || :
