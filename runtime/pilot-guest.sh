#!/bin/sh
# Isolated offline OpenWrt guest lifecycle test for the split pilot packages.
# Never run on a real router. Staged by runtime/pilot-smoke.sh as /etc/rc.local.
exec >/dev/console 2>&1
trap 'echo EASYWRT_FAIL EASYWRT_PILOT_FAIL' EXIT
set -eu
echo EASYWRT_PILOT_START

if [ -f /r19-core.apk ]; then
    pm=apk
    ext=apk
else
    pm=opkg
    ext=ipk
fi
echo "package manager: $pm"
helper=/stage-install.sh

run() {
    if ! "$@" >/tmp/pilot-cmd.log 2>&1; then
        cat /tmp/pilot-cmd.log
        exit 1
    fi
}

expect_fail() {
    if "$@" >/tmp/pilot-expect.log 2>&1; then
        cat /tmp/pilot-expect.log
        echo "expected failure: $*"
        exit 1
    fi
}

installed() {
    pkg=$1
    ver=$2
    if [ "$pm" = apk ]; then
        apk info -e "$pkg=$ver" >/dev/null 2>&1
    else
        opkg status "$pkg" 2>/dev/null | grep -Fx "Version: $ver" >/dev/null
    fi
}

catalog_file() {
    if [ "$pm" = apk ]; then
        printf '%s-%s.apk\n' "$1" "$2"
    else
        printf '%s_%s_all.ipk\n' "$1" "$2"
    fi
}

optional_specs="wifi:easywrt-wifi multiap:easywrt-multiap speedtest:easywrt-addon-speedtest adguard:easywrt-addon-adguard usteer:easywrt-addon-usteer traffic:easywrt-addon-traffic latency:easywrt-addon-latency clientid:easywrt-addon-clientid chanai:easywrt-addon-chanai dns-activity:easywrt-addon-dns-activity history:easywrt-addon-history analytics:easywrt-addon-analytics storage:easywrt-addon-storage cloud:easywrt-addon-cloud sqm:easywrt-addon-sqm parental:easywrt-addon-parental vpn:easywrt-addon-vpn multiwan:easywrt-addon-multiwan notify:easywrt-addon-notify admins:easywrt-addon-admins catalog:easywrt-pilot-catalog"
optional_pkgs="easywrt-wifi easywrt-multiap easywrt-addon-speedtest easywrt-addon-adguard easywrt-addon-usteer easywrt-addon-traffic easywrt-addon-latency easywrt-addon-clientid easywrt-addon-chanai easywrt-addon-dns-activity easywrt-addon-history easywrt-addon-analytics easywrt-addon-storage easywrt-addon-cloud easywrt-addon-sqm easywrt-addon-parental easywrt-addon-vpn easywrt-addon-multiwan easywrt-addon-notify easywrt-addon-admins easywrt-pilot-catalog"
new_optional_files="
www/luci-static/resources/cortex/nlbw.js
usr/share/rpcd/acl.d/easywrt-traffic.json
usr/sbin/cortex-latency
usr/share/rpcd/acl.d/cortex-latency.json
usr/share/rpcd/ucode/cortex-latency.uc
usr/sbin/cortex-clientid
usr/share/cortex-clientid/oui.gz
usr/share/rpcd/acl.d/cortex-clientid.json
usr/share/ucode/cortex/clientid/classify.uc
usr/sbin/cortex-chanai
usr/share/luci/menu.d/easywrt-chanai.json
usr/share/rpcd/acl.d/cortex-chanai.json
etc/init.d/easywrt-activity
usr/share/luci/menu.d/easywrt-dns-activity.json
usr/share/rpcd/ucode/easywrt-activity.uc
usr/share/rpcd/acl.d/easywrt-activity.json
www/luci-static/resources/cortex/history.js
usr/share/rpcd/acl.d/easywrt-history.json
etc/init.d/easywrt-analytics
usr/libexec/easywrt-analytics.uc
usr/share/rpcd/ucode/easywrt-analytics.uc
usr/share/rpcd/acl.d/easywrt-analytics.json
usr/share/ucode/cortex/analyticsstore.uc
usr/share/ucode/cortex/eventhistory.uc
usr/share/ucode/cortex/geoip.uc
usr/share/ucode/cortex/regional.uc
www/luci-static/resources/cortex/regions.css
www/luci-static/resources/cortex/regions.js
www/luci-static/resources/cortex/regionmap.js
etc/init.d/easywrt-cloud
usr/share/rpcd/ucode/easywrt-cloud.uc
usr/share/rpcd/acl.d/easywrt-cloud.json
usr/libexec/easywrt-storage.uc
usr/share/luci/menu.d/easywrt-storage.json
usr/share/rpcd/ucode/easywrt-storage.uc
usr/share/rpcd/acl.d/easywrt-storage.json
www/luci-static/resources/cortex/sqm.js
usr/share/rpcd/acl.d/easywrt-sqm.json
usr/share/rpcd/ucode/easywrt-sqm.uc
usr/share/ucode/cortex/sqm.uc
etc/init.d/easywrt-parental
usr/libexec/easywrt-parental
usr/share/ucode/cortex/parental.uc
usr/share/ucode/cortex/parental_adguard.uc
usr/share/rpcd/ucode/easywrt-parental.uc
usr/share/rpcd/acl.d/easywrt-parental.json
usr/share/luci/menu.d/easywrt-parental.json
www/luci-static/resources/view/cortex/set/parental.js
usr/share/luci/menu.d/easywrt-vpn.json
usr/share/rpcd/acl.d/easywrt-vpn.json
www/luci-static/resources/cortex/wg.js
www/luci-static/resources/view/cortex/set/vpn.js
etc/config/cortex-multiwan
etc/init.d/cortex-multiwan
usr/sbin/cortex-multiwan
usr/share/rpcd/acl.d/cortex-multiwan.json
usr/share/rpcd/ucode/cortex-multiwan.uc
usr/share/ucode/cortex/multiwan.uc
www/luci-static/resources/cortex/multiwan.js
etc/init.d/easywrt-notify
usr/sbin/easywrt-notify
usr/share/luci/menu.d/easywrt-notify.json
usr/share/rpcd/acl.d/easywrt-notify.json
usr/share/rpcd/ucode/easywrt-notify.uc
usr/share/ucode/cortex/notify.uc
www/luci-static/resources/view/cortex/set/notify.js
etc/config/easywrt-admins
usr/share/rpcd/acl.d/easywrt-admins.json
usr/share/rpcd/ucode/easywrt-admins.uc
usr/share/ucode/cortex/admins.uc
"
new_module_objects="cortex.latency cortex.clientid cortex.chanai easywrt.activity easywrt.analytics easywrt.cloud easywrt.storage easywrt.sqm easywrt.parental easywrt.notify easywrt.admins"

install_core() {
    v=$1
    if [ "$pm" = apk ]; then
        run apk --no-network add --force-non-repository --allow-untrusted "/r$v-core.apk"
    else
        run opkg install "/r$v-core.ipk"
    fi
}

install_addons() {
    v=$1
    set --
    for spec in $optional_specs; do
        short=${spec%%:*}
        if [ "$pm" = apk ]; then
            set -- "$@" "/r$v-$short.apk"
        else
            set -- "$@" "/r$v-$short.ipk"
        fi
    done
    if [ "$pm" = apk ]; then
        run apk --no-network add --force-non-repository --allow-untrusted "$@"
    else
        run opkg install "$@"
    fi
}

remove_addons() {
    remove_order="easywrt-addon-cloud easywrt-addon-vpn easywrt-addon-multiwan easywrt-addon-notify easywrt-addon-admins easywrt-addon-sqm easywrt-addon-parental easywrt-addon-history easywrt-addon-analytics easywrt-addon-dns-activity easywrt-addon-clientid easywrt-addon-latency easywrt-addon-traffic easywrt-addon-chanai easywrt-addon-usteer easywrt-addon-adguard easywrt-addon-speedtest easywrt-multiap easywrt-addon-storage easywrt-wifi easywrt-pilot-catalog"
    if [ "$pm" = apk ]; then
        run apk --no-network del $remove_order
    else
        run opkg remove $remove_order
    fi
}

remove_core() {
    if [ "$pm" = apk ]; then
        run apk --no-network del luci-theme-easywrt
    else
        run opkg remove luci-theme-easywrt
    fi
}

rpcd_reload() {
    /etc/init.d/rpcd reload >/dev/null 2>&1 || true
    i=0
    while [ "$i" -lt 15 ]; do
        ubus list >/tmp/ubus-list 2>/dev/null && grep -qx 'easywrt.addons' /tmp/ubus-list && return 0
        sleep 1
        i=$((i+1))
    done
    /etc/init.d/rpcd restart >/dev/null 2>&1 || true
    i=0
    while [ "$i" -lt 15 ]; do
        ubus list >/tmp/ubus-list 2>/dev/null && grep -qx 'easywrt.addons' /tmp/ubus-list && return 0
        sleep 1
        i=$((i+1))
    done
    return 1
}

wait_object() {
    i=0
    while [ "$i" -lt 15 ]; do
        ubus list 2>/dev/null | grep -qx "$1" && return 0
        sleep 1
        i=$((i+1))
    done
    if [ "$1" = easywrt.analytics ]; then
        ucode -S /usr/share/rpcd/ucode/easywrt-analytics.uc || :
        logread | grep -E 'analytics|regional.uc|geoip.uc|rpcd.*[Ee]rror' | tail -20
    fi
    echo "missing rpcd object: $1; present: $(ubus list 2>/dev/null | tr '\n' ' ')"
    return 1
}

wait_object_gone() {
    i=0
    while [ "$i" -lt 15 ]; do
        if ! ubus list 2>/dev/null | grep -qx "$1"; then
            return 0
        fi
        sleep 1
        i=$((i+1))
    done
    echo "rpcd object still registered: $1"
    return 1
}

json_valid() {
    jsonfilter -i "$1" -e '@' >/dev/null 2>&1
}

pkg_owns() {
    pkg=$1
    rel=$2
    if [ "$pm" = apk ]; then
        [ "$(apk -q info -W "/$rel" 2>/dev/null)" = "$pkg" ]
    else
        [ -f "/usr/lib/opkg/info/$pkg.list" ] &&
            grep -Fx "/$rel" "/usr/lib/opkg/info/$pkg.list" >/dev/null
    fi
}

pkg_file_list() {
    pkg=$1
    if [ "$pm" = apk ]; then
        apk info -L "$pkg" 2>/dev/null | while IFS= read -r line; do
            case "$line" in
                ''|*' contains:') continue ;;
                /*) printf '%s\n' "$line" ;;
                *) printf '/%s\n' "$line" ;;
            esac
        done
    else
        cat "/usr/lib/opkg/info/$pkg.list" 2>/dev/null || true
    fi
}

check_pkg_files() {
    pkg=$1
    pkg_file_list "$pkg" > /tmp/pilot-pkg-files
    [ -s /tmp/pilot-pkg-files ] || { echo "package has no files: $pkg"; exit 1; }
    while IFS= read -r path; do
        [ -n "$path" ] || continue
        case "$path" in
            /etc/uci-defaults/97-easywrt-menu-acl|/etc/uci-defaults/99-easywrt) continue ;;
        esac
        [ -e "$path" ] || [ -L "$path" ] || { echo "missing $path from $pkg"; exit 1; }
    done < /tmp/pilot-pkg-files
}

depends_on() {
    pkg=$1
    dep=$2
    if [ "$pm" = apk ]; then
        apk -q info -R "$pkg" 2>/dev/null |
            grep -Eq "(^|[[:space:]])$dep([[:space:]]|$)"
    else
        opkg status "$pkg" 2>/dev/null | sed -n 's/^Depends: //p' |
            tr ',' '\n' | sed 's/^ *//; s/ *$//' |
            grep -Eq "^$dep([[:space:]]|$)"
    fi
}

check_no_analytics_daemon() {
    [ ! -e /etc/easywrt-analytics/events.enabled ]
    [ ! -e /etc/easywrt-analytics/regions.enabled ]
    if ls /etc/rc.d/S*easywrt-analytics >/dev/null 2>&1; then
        echo 'analytics service enabled without an opt-in marker'
        exit 1
    fi
    analytics_state=$(ubus -t 5 call service list '{"name":"easywrt-analytics"}') || exit 1
    if echo "$analytics_state" | grep -Eq '"running"[[:space:]]*:[[:space:]]*true'; then
        echo 'analytics service running without an opt-in marker'
        exit 1
    fi
}

check_no_notify_daemon() {
    if ls /etc/rc.d/S*easywrt-notify >/dev/null 2>&1; then
        echo 'notification service enabled by default'
        exit 1
    fi
    notify_state=$(ubus -t 5 call service list '{"name":"easywrt-notify"}') || exit 1
    if echo "$notify_state" | grep -Eq '"running"[[:space:]]*:[[:space:]]*true'; then
        echo 'notification service running by default'
        exit 1
    fi
}

check_core_minimal() {
    pkg_file_list luci-theme-easywrt > /tmp/pilot-core-files
    [ -s /tmp/pilot-core-files ]
    for rel in $new_optional_files; do
        [ ! -e "/$rel" ] || { echo "core-only unexpectedly has /$rel"; exit 1; }
        if grep -Fx "/$rel" /tmp/pilot-core-files >/dev/null; then
            echo "core owns optional file /$rel"
            exit 1
        fi
    done
    [ ! -e /etc/config/cortex-latency ]
    [ ! -e /etc/config/cortex-chanai ]
    [ ! -e /etc/config/easywrt-notify ]
    [ ! -e /usr/libexec/easywrt-nlbwmon-watchdog ]
    [ ! -e /usr/libexec/easywrt-usb-prepare ]
    [ ! -e /usr/share/ucode/cortex/storage.uc ]
    [ ! -e /usr/share/ucode/cortex/sync.uc ]
    [ ! -e /etc/easywrt-analytics/events.enabled ]
    [ ! -e /etc/easywrt-analytics/regions.enabled ]
    if grep -Eq 'admin/settings/(activity|storage|chanai|notify)' /usr/share/luci/menu.d/easywrt.json; then
        echo 'core menu contains an optional module route'
        exit 1
    fi
    rpcd_reload
    wait_object easywrt
    for obj in $new_module_objects easywrt.protection easywrt.usteer easywrt.aps cortex.speedtest; do
        wait_object_gone "$obj"
    done
    check_no_analytics_daemon
    echo 'core-only has no optional module files, menus, ACLs or rpcd objects'
}

check_full_install() {
    v=$1
    ver=1.1.0-r$v
    for pkg in luci-theme-easywrt $optional_pkgs; do
        installed "$pkg" "$ver"
        check_pkg_files "$pkg"
    done
    for rel in $new_optional_files; do
        [ -e "/$rel" ] || [ -L "/$rel" ] || { echo "missing /$rel"; exit 1; }
    done
    [ -s /etc/config/cortex-latency ]
    [ -s /etc/config/cortex-chanai ]
    [ -s /etc/config/easywrt-notify ]
    [ -s /usr/libexec/easywrt-nlbwmon-watchdog ]
    [ -x /usr/libexec/easywrt-mesh-recover ]
    [ -x /usr/libexec/easywrt-traffic-persist ]
    [ -s /usr/libexec/easywrt-usb-prepare ]
    [ -s /usr/share/ucode/cortex/storage.uc ]
    [ -s /usr/share/ucode/cortex/sync.uc ]
    [ -s /usr/share/ucode/cortex/chanai/engine.uc ]
    [ -s /usr/share/ucode/cortex/clientid/fingerprint.uc ]
    [ -s /usr/share/ucode/cortex/latency.uc ]
    [ -s /usr/share/ucode/cortex/eventhistory.uc ]
    [ -s /usr/share/ucode/cortex/regional.uc ]
    [ -s /usr/share/ucode/cortex/geoip.uc ]
    [ -s /usr/share/ucode/cortex/analyticsstore.uc ]
    for f in \
        /usr/share/luci/menu.d/easywrt-wifi.json \
        /usr/share/luci/menu.d/easywrt-multiap.json \
        /usr/share/luci/menu.d/easywrt-adguard.json \
        /usr/share/luci/menu.d/easywrt-usteer.json \
        /usr/share/luci/menu.d/easywrt-chanai.json \
        /usr/share/luci/menu.d/easywrt-dns-activity.json \
        /usr/share/luci/menu.d/easywrt-storage.json \
        /usr/share/luci/menu.d/easywrt-vpn.json /usr/share/luci/menu.d/easywrt-notify.json; do
        [ -s "$f" ]
        json_valid "$f"
    done
    for f in \
        /usr/share/rpcd/acl.d/easywrt-traffic.json \
        /usr/share/rpcd/acl.d/cortex-latency.json \
        /usr/share/rpcd/acl.d/cortex-clientid.json \
        /usr/share/rpcd/acl.d/cortex-chanai.json \
        /usr/share/rpcd/acl.d/easywrt-activity.json \
        /usr/share/rpcd/acl.d/easywrt-history.json \
        /usr/share/rpcd/acl.d/easywrt-analytics.json \
        /usr/share/rpcd/acl.d/easywrt-cloud.json \
        /usr/share/rpcd/acl.d/easywrt-storage.json \
        /usr/share/rpcd/acl.d/easywrt-sqm.json \
        /usr/share/rpcd/acl.d/easywrt-parental.json \
        /usr/share/rpcd/acl.d/easywrt-vpn.json \
        /usr/share/rpcd/acl.d/cortex-multiwan.json \
        /usr/share/rpcd/acl.d/easywrt-notify.json \
        /usr/share/rpcd/acl.d/easywrt-admins.json \
        /usr/share/rpcd/acl.d/easywrt-wifi.json \
        /usr/share/rpcd/acl.d/easywrt-aps.json \
        /usr/share/rpcd/acl.d/easywrt-protection.json \
        /usr/share/rpcd/acl.d/easywrt-profiles.json \
        /usr/share/rpcd/acl.d/cortex-speedtest.json; do
        [ -s "$f" ]
        json_valid "$f"
    done
    pkg_owns easywrt-multiap usr/libexec/easywrt-mesh-recover
    pkg_owns easywrt-addon-traffic usr/libexec/easywrt-traffic-persist
    pkg_owns easywrt-addon-traffic www/luci-static/resources/cortex/nlbw.js
    pkg_owns easywrt-addon-traffic usr/share/rpcd/acl.d/easywrt-traffic.json
    pkg_owns easywrt-addon-latency usr/sbin/cortex-latency
    pkg_owns easywrt-addon-latency usr/share/ucode/cortex/latency.uc
    pkg_owns easywrt-addon-clientid usr/sbin/cortex-clientid
    pkg_owns easywrt-addon-clientid usr/share/cortex-clientid/oui.gz
    pkg_owns easywrt-addon-clientid usr/share/ucode/cortex/clientid/classify.uc
    pkg_owns easywrt-addon-chanai usr/sbin/cortex-chanai
    pkg_owns easywrt-addon-chanai usr/share/luci/menu.d/easywrt-chanai.json
    pkg_owns easywrt-addon-dns-activity usr/libexec/easywrt-activity.uc
    pkg_owns easywrt-addon-dns-activity usr/share/luci/menu.d/easywrt-dns-activity.json
    pkg_owns easywrt-addon-history www/luci-static/resources/cortex/history.js
    pkg_owns easywrt-addon-history usr/share/rpcd/acl.d/easywrt-history.json
    pkg_owns easywrt-addon-analytics usr/libexec/easywrt-analytics.uc
    pkg_owns easywrt-addon-analytics usr/share/rpcd/acl.d/easywrt-analytics.json
    pkg_owns easywrt-addon-analytics usr/share/ucode/cortex/regional.uc
    pkg_owns easywrt-addon-analytics www/luci-static/resources/cortex/regionmap.js
    pkg_owns easywrt-addon-cloud usr/share/rpcd/ucode/easywrt-cloud.uc
    pkg_owns easywrt-addon-cloud usr/share/rpcd/acl.d/easywrt-cloud.json
    pkg_owns easywrt-addon-storage usr/libexec/easywrt-usb-prepare
    pkg_owns easywrt-addon-storage usr/share/luci/menu.d/easywrt-storage.json
    pkg_owns easywrt-addon-sqm www/luci-static/resources/cortex/sqm.js
    pkg_owns easywrt-addon-sqm usr/share/rpcd/acl.d/easywrt-sqm.json
    pkg_owns easywrt-addon-sqm usr/share/rpcd/ucode/easywrt-sqm.uc
    pkg_owns easywrt-addon-sqm usr/share/ucode/cortex/sqm.uc
    pkg_owns easywrt-addon-parental etc/init.d/easywrt-parental
    pkg_owns easywrt-addon-parental usr/libexec/easywrt-parental
    pkg_owns easywrt-addon-parental usr/share/ucode/cortex/parental.uc
    pkg_owns easywrt-addon-parental usr/share/ucode/cortex/parental_adguard.uc
    pkg_owns easywrt-addon-parental usr/share/rpcd/ucode/easywrt-parental.uc
    pkg_owns easywrt-addon-parental usr/share/rpcd/acl.d/easywrt-parental.json
    pkg_owns easywrt-addon-parental usr/share/luci/menu.d/easywrt-parental.json
    pkg_owns easywrt-addon-parental www/luci-static/resources/view/cortex/set/parental.js
    pkg_owns easywrt-addon-vpn www/luci-static/resources/cortex/wg.js
    pkg_owns easywrt-addon-vpn usr/share/luci/menu.d/easywrt-vpn.json
    pkg_owns easywrt-addon-multiwan usr/sbin/cortex-multiwan
    pkg_owns easywrt-addon-multiwan usr/share/rpcd/acl.d/cortex-multiwan.json
    pkg_owns easywrt-addon-notify usr/sbin/easywrt-notify
    pkg_owns easywrt-addon-notify usr/share/luci/menu.d/easywrt-notify.json
    pkg_owns easywrt-addon-admins etc/config/easywrt-admins
    pkg_owns easywrt-addon-admins usr/share/rpcd/acl.d/easywrt-admins.json
    pkg_owns easywrt-addon-admins usr/share/rpcd/ucode/easywrt-admins.uc
    pkg_owns easywrt-addon-admins usr/share/ucode/cortex/admins.uc
    for pkg in $optional_pkgs; do
        depends_on "$pkg" luci-theme-easywrt
    done
    depends_on easywrt-multiap easywrt-wifi
    depends_on easywrt-addon-usteer easywrt-wifi
    depends_on easywrt-addon-chanai easywrt-wifi
    depends_on easywrt-addon-cloud easywrt-addon-storage
    rpcd_reload
    have_socket=0
    [ -s /usr/lib/ucode/socket.so ] && have_socket=1
    required_objects="easywrt easywrt.update easywrt.addons easywrt.protection easywrt.usteer easywrt.aps cortex.clientid cortex.chanai easywrt.activity easywrt.analytics easywrt.cloud easywrt.storage easywrt.sqm easywrt.parental easywrt.notify easywrt.admins"
    if [ "$have_socket" = 1 ]; then
        required_objects="$required_objects cortex.speedtest cortex.latency"
    else
        echo 'note: cortex.speedtest and cortex.latency rpcd registration requires ucode-mod-socket, absent from this minimal guest'
    fi
    for obj in $required_objects; do
        wait_object "$obj"
    done
    if [ "$have_socket" = 1 ]; then
        ubus -t 5 call cortex.speedtest status >/dev/null
        ubus -t 5 call cortex.latency status >/dev/null
        echo 'socket.so: cortex.speedtest and cortex.latency status passed'
    fi
    ubus -t 5 call cortex.clientid list >/dev/null
    ubus -t 5 call cortex.chanai status >/dev/null
    ubus -t 5 call easywrt.activity snapshot >/dev/null
    ubus -t 5 call easywrt.analytics status >/dev/null
    ubus -t 5 call easywrt.analytics routes | grep -q '"routes"'
    ubus -t 5 call easywrt.timeline events | grep -q '"events"'
    ubus -t 5 call cortex.hw hardware >/dev/null
    ubus -t 5 call easywrt.storage status >/dev/null
    ubus -t 5 call easywrt.cloud status >/dev/null
    ubus -t 5 call easywrt.sqm status | grep -q '"ok": true'
    ubus -t 5 call easywrt.parental status | grep -q '"enabled": false'
    [ ! -e /etc/config/easywrt_parental ]
    if /etc/init.d/easywrt-parental enabled; then echo 'unexpected parental activation'; exit 1; fi
    ubus -t 5 call easywrt.notify status | grep -q '"enabled": false'
    check_no_notify_daemon
    if [ ! -e /etc/easywrt-analytics/events.enabled ] && [ ! -e /etc/easywrt-analytics/regions.enabled ]; then
        check_no_analytics_daemon
    fi
    echo "all 22 pilot packages installed at r$v; ownership, menus/ACLs, dependencies and real rpcd objects verified"
}

check_removed() {
    for pkg in $optional_pkgs; do
        if installed "$pkg" 1.1.0-r20 || installed "$pkg" 1.1.0-r19; then
            echo "package still installed after removal: $pkg"
            exit 1
        fi
    done
    for rel in $new_optional_files; do
        [ "$rel" = etc/config/easywrt-admins ] && continue
        [ ! -e "/$rel" ] && [ ! -L "/$rel" ] || { echo "removed module file remains: /$rel"; exit 1; }
    done
    [ -f /etc/config/easywrt-admins ] || { echo "administrator metadata was not preserved"; exit 1; }
    [ ! -e /usr/share/luci/menu.d/easywrt-wifi.json ]
    [ ! -e /usr/share/luci/menu.d/easywrt-multiap.json ]
    [ ! -e /usr/share/luci/menu.d/easywrt-adguard.json ]
    [ ! -e /usr/share/luci/menu.d/easywrt-usteer.json ]
    [ ! -e /usr/share/rpcd/ucode/cortex-speedtest.uc ]
    [ ! -e /usr/libexec/easywrt-ap-poll ]
    [ ! -e /usr/libexec/easywrt-mesh-recover ]
    [ ! -e /usr/libexec/easywrt-traffic-persist ]
    [ ! -e /usr/libexec/easywrt-adguard-account ]
    [ ! -e /usr/share/rpcd/ucode/easywrt-usteer.uc ]
    [ ! -e /usr/libexec/easywrt-nlbwmon-watchdog ]
    [ ! -e /usr/libexec/easywrt-usb-prepare ]
    [ ! -e /usr/share/ucode/cortex/storage.uc ]
    [ ! -e /usr/share/ucode/cortex/sync.uc ]
    [ ! -e /etc/easywrt/addons-catalog.json ]
    for svc in cortex-latency cortex-clientid cortex-chanai easywrt-activity \
        easywrt-analytics easywrt-cloud easywrt-nlbwmon-watchdog easywrt-notify; do
        if ls /etc/rc.d/S*"$svc" >/dev/null 2>&1; then
            echo "removed module service still enabled: $svc"
            exit 1
        fi
    done
    rpcd_reload
    for obj in $new_module_objects easywrt.protection easywrt.usteer easywrt.aps cortex.speedtest; do
        wait_object_gone "$obj"
    done
    echo 'add-on packages, files, services and rpcd objects removed'
}

[ ! -e /etc/config/easywrt ]
[ ! -e /www/luci-static/easywrt/cascade.css ]

# Preflight/staging guards refuse bad sets before any target mutation.
run /bin/sh "$helper" preflight --artifacts /r20 --mode full --pm "$pm"
if [ "$pm" = apk ]; then
    speed_file=easywrt-addon-speedtest-1.1.0-r20.apk
    wifi_file=easywrt-wifi-1.1.0-r20.apk
else
    speed_file=easywrt-addon-speedtest_1.1.0-r20_all.ipk
    wifi_file=easywrt-wifi_1.1.0-r20_all.ipk
fi
rm -rf /tmp/tamper-r20 /tmp/missing-r20 /tmp/partial-stage /tmp/corrupt-stage
cp -R /r20 /tmp/tamper-r20
printf 'tamper\n' >> "/tmp/tamper-r20/$speed_file"
expect_fail /bin/sh "$helper" preflight --artifacts /tmp/tamper-r20 --mode full --pm "$pm"
grep -q 'checksum mismatch' /tmp/pilot-expect.log
cp -R /r20 /tmp/missing-r20
rm -f "/tmp/missing-r20/$wifi_file"
expect_fail /bin/sh "$helper" preflight --artifacts /tmp/missing-r20 --mode full --pm "$pm"
grep -q 'missing artifact' /tmp/pilot-expect.log
[ ! -e /etc/config/easywrt ]
[ ! -e /www/luci-static/easywrt/cascade.css ]
[ ! -e /etc/easywrt/addons-catalog.json ]
echo 'preflight refused tampered and missing artifacts without mutating the target'

# Fresh clean install through the opt-in staging helper; package hooks mark pending.
run /bin/sh "$helper" preflight --artifacts /r19 --mode core --pm "$pm"
run /bin/sh "$helper" stage --artifacts /r19 --stage /tmp/stage-r19-core --mode core --pm "$pm"
[ ! -e /etc/config/easywrt ]
run /bin/sh "$helper" apply --stage /tmp/stage-r19-core --confirm --pm "$pm"
installed luci-theme-easywrt 1.1.0-r19
[ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ]
[ "$(uci -q get easywrt.onboarding.state)" = pending ]
[ ! -e /usr/share/luci/menu.d/easywrt-wifi.json ]
[ ! -e /usr/share/luci/menu.d/easywrt-multiap.json ]
[ ! -e /usr/share/luci/menu.d/easywrt-adguard.json ]
[ ! -e /usr/share/luci/menu.d/easywrt-usteer.json ]
[ ! -e /usr/share/rpcd/ucode/cortex-speedtest.uc ]
[ ! -e /usr/libexec/easywrt-ap-poll ]
[ ! -e /usr/libexec/easywrt-adguard-account ]
[ ! -e /usr/share/rpcd/ucode/easywrt-usteer.uc ]
check_core_minimal

install_addons 19
check_full_install 19
run usign -V -p /etc/easywrt/addons.pub -m /etc/easywrt/addons-catalog.json \
    -x /etc/easywrt/addons-catalog.json.sig
[ -s "/etc/easywrt/addons/$(catalog_file luci-theme-easywrt 1.1.0-r19)" ]
[ -s "/etc/easywrt/addons/$(catalog_file easywrt-addon-speedtest 1.1.0-r19)" ]
[ -s "/etc/easywrt/addons/$(catalog_file easywrt-addon-sqm 1.1.0-r19)" ]
[ -s "/etc/easywrt/addons/$(catalog_file easywrt-addon-parental 1.1.0-r19)" ]
[ -s "/etc/easywrt/addons/$(catalog_file easywrt-addon-cloud 1.1.0-r19)" ]
echo 'optional pilot packages installed and catalog signature verified'

ubus call easywrt.analytics configure '{"events":true}' | tee /tmp/analytics-status | grep -q '"events": true' || { cat /tmp/analytics-status; exit 1; }
for n in 1 2 3 4 5; do
    [ -s /etc/easywrt-analytics/events.json ] && break
    sleep 1
done
[ -s /etc/easywrt-analytics/events.json ] || {
    ubus call easywrt.analytics status
    ucode -e 'import * as store from "cortex.analyticsstore"; print(sprintf("%J", store.checkpoint(true)));'
    exit 1
}
ubus call easywrt.timeline events | grep -q '"persistent": true'
ubus call easywrt.analytics configure '{"events":false}' | grep -q '"events": false'
sleep 1
check_no_analytics_daemon
echo 'event collection opt-in, checkpoint and stop verified'

uci set easywrt.onboarding.state='complete'
uci set easywrt.onboarding.step='9'
uci set easywrt.update.auto='0'
uci commit easywrt
sed -i "s/option enabled '0'/option enabled '1'/" /etc/config/cortex-speedtest
printf '\n# preserved-by-test\n' >> /etc/config/cortex-speedtest
printf '\n# preserved-latency\n' >> /etc/config/cortex-latency
printf '\n# preserved-chanai\n' >> /etc/config/cortex-chanai
mkdir -p /etc/cortex-clientid /tmp/cortex-clientid /etc/easywrt-activity /etc/easywrt-analytics /mnt/data
printf '{"clients":{}}\n' > /etc/cortex-clientid/cache.json
printf '{}\n' > /tmp/cortex-clientid/clients.json
printf 'dnsmasq\n' > /etc/easywrt-activity/enabled
printf '1\n' > /etc/easywrt-analytics/events.enabled
printf '{"keep":true}\n' > /etc/easywrt-analytics/state.json
printf 'keep\n' > /mnt/data/history-test
mkdir -p /etc/easywrt-aps
printf 'keep\n' > /etc/easywrt-aps/trust-test
sha256sum /etc/config/easywrt /etc/config/easywrt-admins /etc/config/cortex-speedtest \
    /etc/config/cortex-latency /etc/config/cortex-chanai \
    /etc/cortex-clientid/cache.json /tmp/cortex-clientid/clients.json \
    /etc/easywrt-activity/enabled /etc/easywrt-analytics/events.enabled \
    /etc/easywrt-analytics/state.json /mnt/data/history-test > /tmp/configs.before

# Stage both signed compatible sets before replacement; partial staging is refused.
run /bin/sh "$helper" stage --artifacts /r19 --stage /tmp/stage-r19-full --mode full --pm "$pm"
run /bin/sh "$helper" stage --artifacts /r20 --stage /tmp/stage-r20-full --mode full --pm "$pm"
mkdir -p /tmp/partial-stage/packages
expect_fail /bin/sh "$helper" apply --stage /tmp/partial-stage --confirm --pm "$pm"
grep -q 'partial staging refused' /tmp/pilot-expect.log
expect_fail /bin/sh "$helper" stage --artifacts /r20 --stage /tmp/partial-stage --mode full --pm "$pm"
cp -R /tmp/stage-r20-full /tmp/corrupt-stage
printf 'tamper\n' >> "/tmp/corrupt-stage/packages/$speed_file"
expect_fail /bin/sh "$helper" apply --stage /tmp/corrupt-stage --confirm --pm "$pm"
grep -q 'checksum mismatch' /tmp/pilot-expect.log
sha256sum -c /tmp/configs.before >/dev/null
installed luci-theme-easywrt 1.1.0-r19
[ "$(uci -q get easywrt.onboarding.state)" = complete ]
echo 'staging verified both sets and refused partial or tampered stages before mutation'

run /bin/sh "$helper" apply --stage /tmp/stage-r20-full --confirm --pm "$pm"
check_full_install 20
sha256sum -c /tmp/configs.before >/dev/null
grep -qx keep /etc/easywrt-aps/trust-test
grep -q '# preserved-latency' /etc/config/cortex-latency
grep -q '# preserved-chanai' /etc/config/cortex-chanai
[ "$(uci -q get easywrt.onboarding.state)" = complete ]
[ ! -e "/etc/easywrt/addons/$(catalog_file luci-theme-easywrt 1.1.0-r19)" ]
[ -s "/etc/easywrt/addons/$(catalog_file luci-theme-easywrt 1.1.0-r20)" ]
[ -s "/etc/easywrt/addons/$(catalog_file easywrt-addon-traffic 1.1.0-r20)" ]
echo 'all pilot packages upgraded to r20 with config, module data, AP trust and complete setup state preserved'

run /bin/sh "$helper" rollback --stage /tmp/stage-r19-full --confirm --pm "$pm"
check_full_install 19
sha256sum -c /tmp/configs.before >/dev/null
grep -qx keep /etc/easywrt-aps/trust-test
[ "$(uci -q get easywrt.onboarding.state)" = complete ]
[ -s "/etc/easywrt/addons/$(catalog_file luci-theme-easywrt 1.1.0-r19)" ]
[ ! -e "/etc/easywrt/addons/$(catalog_file luci-theme-easywrt 1.1.0-r20)" ]
echo "$pm rollback via staged signed set restored r19 and preserved config/AP trust"

remove_addons
check_removed
sha256sum -c /tmp/configs.before >/dev/null
grep -q '# preserved-latency' /etc/config/cortex-latency
grep -q '# preserved-chanai' /etc/config/cortex-chanai
grep -qx dnsmasq /etc/easywrt-activity/enabled
grep -qx 1 /etc/easywrt-analytics/events.enabled
grep -q '"keep":true' /etc/easywrt-analytics/state.json
grep -qx keep /mnt/data/history-test
echo 'add-on config and module data preserved after removal'
installed luci-theme-easywrt 1.1.0-r19
[ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ]
echo 'add-on removal kept core and theme'

# Reinstall the complete add-on set over the preserved config, then remove it again.
install_addons 19
check_full_install 19
sha256sum -c /tmp/configs.before >/dev/null
grep -qx keep /etc/easywrt-aps/trust-test
echo 'full add-on reinstall over preserved config verified'
remove_addons
check_removed
sha256sum -c /tmp/configs.before >/dev/null
echo 'second removal preserved config and left only core installed'

remove_core
if installed luci-theme-easywrt 1.1.0-r19 || installed luci-theme-easywrt 1.1.0-r20; then
    echo 'core package still installed after removal'
    exit 1
fi
[ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/bootstrap ]
[ ! -e /www/luci-static/easywrt/cascade.css ]
[ "$(uci -q get easywrt.onboarding.state)" = complete ]
grep -q "option enabled '1'" /etc/config/cortex-speedtest
sha256sum -c /tmp/configs.before >/dev/null
echo 'core removal restored Bootstrap and preserved settings'

run /bin/sh "$helper" preflight --artifacts /r19 --mode core --pm "$pm"
grep -q '^state: restored$' /tmp/pilot-cmd.log
run /bin/sh "$helper" stage --artifacts /r19 --stage /tmp/stage-r19-restored --mode core --pm "$pm"
run /bin/sh "$helper" apply --stage /tmp/stage-r19-restored --confirm --pm "$pm"
installed luci-theme-easywrt 1.1.0-r19
[ "$(uci -q get easywrt.onboarding.state)" = complete ]
[ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ]
sha256sum /etc/config/easywrt /etc/config/cortex-speedtest > /tmp/restored.before
run /bin/sh "$helper" apply --stage /tmp/stage-r19-restored --confirm --pm "$pm"
grep -q 'already installed' /tmp/pilot-cmd.log
sha256sum -c /tmp/restored.before >/dev/null
[ "$(uci -q get easywrt.onboarding.state)" = complete ]
echo 'restored-state install preserved config and setup marker; repeat apply was a no-op'

trap - EXIT
echo EASYWRT_PASS EASYWRT_PILOT_PASS
