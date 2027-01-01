#!/bin/sh
# Isolated offline OpenWrt guest migration rehearsal for the split pilot.
# Never run on a real router. Staged by runtime/migration-smoke.sh as /etc/rc.local.
exec >/dev/console 2>&1
trap 'echo EASYWRT_FAIL EASYWRT_MIGRATION_FAIL' EXIT
set -eu
echo EASYWRT_MIGRATION_START

if [ -f /r19-core.apk ]; then
    pm=apk
    ext=apk
else
    pm=opkg
    ext=ipk
fi
echo "package manager: $pm"
if [ "$pm" = apk ]; then
    echo "note: APK installs local staged packages with --force-non-repository --allow-untrusted; catalog usign and digest guards remain enforced"
else
    echo "note: OPKG rollback and partial recovery use --force-downgrade; catalog usign and digest guards remain enforced"
fi

v19=1.1.0-r19
v20=1.1.0-r20
helper=/stage-install.sh
migrate_stage=
split_addons="easywrt-wifi easywrt-multiap easywrt-addon-speedtest easywrt-addon-adguard easywrt-addon-usteer easywrt-addon-traffic easywrt-addon-latency easywrt-addon-clientid easywrt-addon-chanai easywrt-addon-dns-activity easywrt-addon-history easywrt-addon-analytics easywrt-addon-cloud easywrt-addon-storage easywrt-addon-sqm easywrt-addon-vpn easywrt-addon-multiwan easywrt-addon-notify easywrt-addon-parental easywrt-addon-admins easywrt-pilot-catalog"
split_pkgs="luci-theme-easywrt $split_addons"
split_remove_order="easywrt-addon-cloud easywrt-addon-vpn easywrt-addon-multiwan easywrt-addon-notify easywrt-addon-parental easywrt-addon-admins easywrt-addon-sqm easywrt-addon-history easywrt-addon-analytics easywrt-addon-dns-activity easywrt-addon-clientid easywrt-addon-latency easywrt-addon-traffic easywrt-addon-chanai easywrt-addon-usteer easywrt-addon-adguard easywrt-addon-speedtest easywrt-multiap easywrt-addon-storage easywrt-wifi easywrt-pilot-catalog"
bundled_ver=$v19
bundled_pkg=/r19-core.$ext
bundled_optional_expected=31
bundled_missing_optional=
preserve_easywrt_config=1
findings=0

say() { echo "$*"; }
fail() {
    echo "EASYWRT_MIGRATION_ERROR: $*"
    exit 1
}
finding() {
    echo "EASYWRT_FINDING: $*"
    findings=$((findings + 1))
}

run() {
    if ! "$@" >/tmp/mig-cmd.log 2>&1; then
        echo "command failed: $*"
        cat /tmp/mig-cmd.log
        exit 1
    fi
}

installed() {
    pkg=$1
    ver=${2:-}
    if [ "$pm" = apk ]; then
        if [ -n "$ver" ]; then
            apk info -e "$pkg=$ver" >/dev/null 2>&1
        else
            apk info -e "$pkg" >/dev/null 2>&1
        fi
    else
        if [ -n "$ver" ]; then
            opkg status "$pkg" 2>/dev/null | grep -Fx "Version: $ver" >/dev/null
        else
            opkg status "$pkg" 2>/dev/null | grep -q '^Status:.* installed' >/dev/null
        fi
    fi
}

cat > /tmp/optional-manifest <<'EOF'
easywrt-addon-speedtest etc/config/cortex-speedtest
easywrt-addon-speedtest etc/init.d/cortex-speedtest
easywrt-addon-speedtest usr/sbin/cortex-speedtest
easywrt-addon-speedtest usr/share/rpcd/acl.d/cortex-speedtest.json
easywrt-addon-speedtest usr/share/rpcd/ucode/cortex-speedtest.uc
easywrt-addon-speedtest usr/share/ucode/cortex/speedtest.uc
easywrt-addon-speedtest www/luci-static/resources/cortex/speedtest.js
easywrt-multiap etc/init.d/easywrt-aps
easywrt-multiap usr/libexec/easywrt-ap-poll
easywrt-multiap usr/libexec/easywrt-mesh-recover
easywrt-multiap usr/libexec/easywrt-ap-report.uc
easywrt-multiap usr/share/easywrt/ap-enroll.sh
easywrt-multiap usr/share/easywrt/ap-revoke.sh
easywrt-multiap usr/share/luci/menu.d/easywrt-multiap.json
easywrt-multiap usr/share/rpcd/acl.d/easywrt-aps.json
easywrt-multiap usr/share/rpcd/ucode/easywrt-aps.uc
easywrt-multiap www/luci-static/resources/cortex/accesspoints.js
easywrt-multiap www/luci-static/resources/view/cortex/set/accesspoints.js
easywrt-wifi usr/share/luci/menu.d/easywrt-wifi.json
easywrt-wifi usr/share/rpcd/acl.d/easywrt-wifi.json
easywrt-wifi www/luci-static/resources/cortex/radio.js
easywrt-wifi www/luci-static/resources/cortex/repeater.js
easywrt-wifi www/luci-static/resources/cortex/repeaterui.js
easywrt-wifi www/luci-static/resources/cortex/wifiwan.js
easywrt-wifi www/luci-static/resources/cortex/wifiwanui.js
easywrt-wifi www/luci-static/resources/view/cortex/set/wifi.js
easywrt-addon-adguard usr/libexec/easywrt-adguard-account
easywrt-addon-adguard usr/share/luci/menu.d/easywrt-adguard.json
easywrt-addon-adguard usr/share/rpcd/acl.d/easywrt-protection.json
easywrt-addon-adguard usr/share/rpcd/ucode/easywrt-protection.uc
easywrt-addon-adguard usr/share/ucode/cortex/blocking.uc
easywrt-addon-adguard www/luci-static/resources/view/cortex/set/protection.js
easywrt-addon-usteer usr/share/luci/menu.d/easywrt-usteer.json
easywrt-addon-usteer usr/share/rpcd/acl.d/easywrt-profiles.json
easywrt-addon-usteer usr/share/rpcd/ucode/easywrt-usteer.uc
easywrt-addon-usteer www/luci-static/resources/cortex/profiles.js
easywrt-addon-usteer www/luci-static/resources/cortex/steering-form.css
easywrt-addon-usteer www/luci-static/resources/view/cortex/set/profiles.js
easywrt-addon-traffic etc/init.d/easywrt-nlbwmon-watchdog
easywrt-addon-traffic usr/libexec/easywrt-nlbwmon-watchdog
easywrt-addon-traffic usr/libexec/easywrt-traffic-persist
easywrt-addon-traffic usr/share/rpcd/acl.d/easywrt-traffic.json
easywrt-addon-traffic www/luci-static/resources/cortex/nlbw.js
easywrt-addon-latency etc/config/cortex-latency
easywrt-addon-latency etc/init.d/cortex-latency
easywrt-addon-latency usr/sbin/cortex-latency
easywrt-addon-latency usr/share/rpcd/acl.d/cortex-latency.json
easywrt-addon-latency usr/share/rpcd/ucode/cortex-latency.uc
easywrt-addon-latency usr/share/ucode/cortex/latency.uc
easywrt-addon-latency www/luci-static/resources/cortex/latency.js
easywrt-addon-clientid etc/init.d/cortex-clientid
easywrt-addon-clientid usr/sbin/cortex-clientid
easywrt-addon-clientid usr/share/cortex-clientid/oui.gz
easywrt-addon-clientid usr/share/rpcd/acl.d/cortex-clientid.json
easywrt-addon-clientid usr/share/rpcd/ucode/cortex-clientid.uc
easywrt-addon-clientid usr/share/ucode/cortex/clientid/classify.uc
easywrt-addon-clientid usr/share/ucode/cortex/clientid/dhcp.uc
easywrt-addon-clientid usr/share/ucode/cortex/clientid/dns.uc
easywrt-addon-clientid usr/share/ucode/cortex/clientid/fingerprint.uc
easywrt-addon-clientid usr/share/ucode/cortex/clientid/history.uc
easywrt-addon-clientid usr/share/ucode/cortex/clientid/mdns.uc
easywrt-addon-clientid usr/share/ucode/cortex/clientid/oui.uc
easywrt-addon-clientid usr/share/ucode/cortex/clientid/override.uc
easywrt-addon-clientid usr/share/ucode/cortex/clientid/state.uc
easywrt-addon-clientid usr/share/ucode/cortex/clientid/wire.uc
easywrt-addon-chanai etc/config/cortex-chanai
easywrt-addon-chanai etc/init.d/cortex-chanai
easywrt-addon-chanai usr/sbin/cortex-chanai
easywrt-addon-chanai usr/share/luci/menu.d/easywrt-chanai.json
easywrt-addon-chanai usr/share/rpcd/acl.d/cortex-chanai.json
easywrt-addon-chanai usr/share/rpcd/ucode/cortex-chanai.uc
easywrt-addon-chanai usr/share/ucode/cortex/chanai.uc
easywrt-addon-chanai usr/share/ucode/cortex/chanai/engine.uc
easywrt-addon-chanai usr/share/ucode/cortex/chanai/sys.uc
easywrt-addon-chanai www/luci-static/resources/cortex/chanai.css
easywrt-addon-chanai www/luci-static/resources/cortex/chanai.js
easywrt-addon-chanai www/luci-static/resources/view/cortex/set/chanai.js
easywrt-addon-dns-activity etc/init.d/easywrt-activity
easywrt-addon-dns-activity usr/libexec/easywrt-activity.uc
easywrt-addon-dns-activity usr/libexec/easywrt-adguard.uc
easywrt-addon-dns-activity usr/libexec/easywrt-dns-control
easywrt-addon-dns-activity usr/share/easywrt/activity-notices.txt
easywrt-addon-dns-activity usr/share/easywrt/activity.json
easywrt-addon-dns-activity usr/share/luci/menu.d/easywrt-dns-activity.json
easywrt-addon-dns-activity usr/share/rpcd/acl.d/easywrt-activity.json
easywrt-addon-dns-activity usr/share/rpcd/ucode/easywrt-activity.uc
easywrt-addon-dns-activity www/luci-static/resources/cortex/activity.js
easywrt-addon-dns-activity www/luci-static/resources/view/cortex/set/activity.js
easywrt-addon-history usr/share/rpcd/acl.d/easywrt-history.json
easywrt-addon-history www/luci-static/resources/cortex/history.js
easywrt-addon-analytics etc/init.d/easywrt-analytics
easywrt-addon-analytics usr/libexec/easywrt-analytics.uc
easywrt-addon-analytics usr/share/rpcd/acl.d/easywrt-analytics.json
easywrt-addon-analytics usr/share/rpcd/ucode/easywrt-analytics.uc
easywrt-addon-analytics usr/share/ucode/cortex/analyticsstore.uc
easywrt-addon-analytics usr/share/ucode/cortex/eventhistory.uc
easywrt-addon-analytics usr/share/ucode/cortex/geoip.uc
easywrt-addon-analytics usr/share/ucode/cortex/regional.uc
easywrt-addon-analytics www/luci-static/resources/cortex/regions.css
easywrt-addon-analytics www/luci-static/resources/cortex/regions.js
easywrt-addon-analytics www/luci-static/resources/cortex/regionmap.js
easywrt-addon-cloud etc/init.d/easywrt-cloud
easywrt-addon-cloud usr/libexec/easywrt-cloud.uc
easywrt-addon-cloud usr/share/rpcd/acl.d/easywrt-cloud.json
easywrt-addon-cloud usr/share/rpcd/ucode/easywrt-cloud.uc
easywrt-addon-cloud usr/share/ucode/cortex/cloud.uc
easywrt-addon-cloud usr/share/ucode/cortex/historystore.uc
easywrt-addon-cloud usr/share/ucode/cortex/sync.uc
easywrt-addon-cloud www/luci-static/resources/cortex/cloud.js
easywrt-addon-storage usr/libexec/easywrt-storage.uc
easywrt-addon-storage usr/libexec/easywrt-usb-prepare
easywrt-addon-storage usr/share/luci/menu.d/easywrt-storage.json
easywrt-addon-storage usr/share/rpcd/acl.d/easywrt-storage.json
easywrt-addon-storage usr/share/rpcd/ucode/easywrt-storage.uc
easywrt-addon-storage usr/share/ucode/cortex/prepare.uc
easywrt-addon-storage usr/share/ucode/cortex/storage.uc
easywrt-addon-storage usr/share/ucode/cortex/usb.uc
easywrt-addon-storage www/luci-static/resources/cortex/storage.css
easywrt-addon-storage www/luci-static/resources/cortex/storage.js
easywrt-addon-storage www/luci-static/resources/view/cortex/set/storage.js
easywrt-addon-sqm usr/share/rpcd/acl.d/easywrt-sqm.json
easywrt-addon-sqm usr/share/rpcd/ucode/easywrt-sqm.uc
easywrt-addon-sqm usr/share/ucode/cortex/sqm.uc
easywrt-addon-parental etc/init.d/easywrt-parental
easywrt-addon-parental usr/libexec/easywrt-parental
easywrt-addon-parental usr/share/ucode/cortex/parental.uc
easywrt-addon-parental usr/share/ucode/cortex/parental_adguard.uc
easywrt-addon-parental usr/share/rpcd/ucode/easywrt-parental.uc
easywrt-addon-parental usr/share/rpcd/acl.d/easywrt-parental.json
easywrt-addon-parental usr/share/luci/menu.d/easywrt-parental.json
easywrt-addon-parental www/luci-static/resources/view/cortex/set/parental.js
easywrt-addon-sqm www/luci-static/resources/cortex/sqm.js
easywrt-addon-vpn usr/share/luci/menu.d/easywrt-vpn.json
easywrt-addon-vpn usr/share/rpcd/acl.d/easywrt-vpn.json
easywrt-addon-vpn www/luci-static/resources/cortex/wg.js
easywrt-addon-vpn www/luci-static/resources/view/cortex/set/vpn.js
easywrt-addon-multiwan etc/config/cortex-multiwan
easywrt-addon-multiwan etc/init.d/cortex-multiwan
easywrt-addon-multiwan usr/sbin/cortex-multiwan
easywrt-addon-multiwan usr/share/rpcd/acl.d/cortex-multiwan.json
easywrt-addon-multiwan usr/share/rpcd/ucode/cortex-multiwan.uc
easywrt-addon-multiwan usr/share/ucode/cortex/multiwan.uc
easywrt-addon-multiwan www/luci-static/resources/cortex/multiwan.js
easywrt-addon-notify etc/config/easywrt-notify
easywrt-addon-notify etc/init.d/easywrt-notify
easywrt-addon-notify usr/sbin/easywrt-notify
easywrt-addon-notify usr/share/luci/menu.d/easywrt-notify.json
easywrt-addon-notify usr/share/rpcd/acl.d/easywrt-notify.json
easywrt-addon-notify usr/share/rpcd/ucode/easywrt-notify.uc
easywrt-addon-notify usr/share/ucode/cortex/notify.uc
easywrt-addon-notify www/luci-static/resources/view/cortex/set/notify.js
easywrt-addon-admins etc/config/easywrt-admins
easywrt-addon-admins usr/share/luci/menu.d/easywrt-admins.json
easywrt-addon-admins usr/share/rpcd/acl.d/easywrt-admins.json
easywrt-addon-admins usr/share/rpcd/ucode/easywrt-admins.uc
easywrt-addon-admins usr/share/ucode/cortex/admins.uc
easywrt-addon-admins www/luci-static/resources/view/cortex/admins.js
EOF

cat > /tmp/new-split-files <<'EOF'
usr/libexec/easywrt-mesh-recover
usr/libexec/easywrt-traffic-persist
usr/share/luci/menu.d/easywrt-multiap.json
usr/share/luci/menu.d/easywrt-wifi.json
usr/share/rpcd/acl.d/easywrt-wifi.json
usr/share/luci/menu.d/easywrt-adguard.json
usr/share/luci/menu.d/easywrt-usteer.json
usr/share/rpcd/ucode/easywrt-usteer.uc
EOF

owner_map() {
    out=$1
    : > "$out"
    if [ "$pm" = apk ]; then
        awk '
            /^P:/ { pkg = substr($0, 3) }
            /^F:/ { dir = substr($0, 3) }
            /^R:/ { print dir "/" substr($0, 3) "\t" pkg }
        ' /lib/apk/db/installed >> "$out"
    else
        for f in /usr/lib/opkg/info/*.list; do
            [ -f "$f" ] || continue
            pkg=${f##*/}
            pkg=${pkg%.list}
            while IFS= read -r path; do
                [ -n "$path" ] || continue
                case "$path" in */) continue ;; esac
                printf '%s\t%s\n' "${path#/}" "$pkg" >> "$out"
            done < "$f"
        done
    fi
}

clean_sidecars() {
    for f in \
        /etc/config/easywrt-opkg /etc/config/cortex-speedtest-opkg \
        /etc/config/cortex-chanai-opkg /etc/config/cortex-latency-opkg \
        /etc/config/easywrt.apk-new /etc/config/cortex-speedtest.apk-new \
        /etc/config/cortex-chanai.apk-new /etc/config/cortex-latency.apk-new; do
        if [ -e "$f" ]; then
            echo "note: package manager left conffile sidecar $f; removing unused new default"
            rm -f "$f"
        fi
    done
}

verify_ownership() {
    phase=$1
    owner_map /tmp/owner-all.tsv
    dup=$(cut -f1 /tmp/owner-all.tsv | sort | uniq -d)
    [ -z "$dup" ] || fail "duplicate file ownership: $dup"
    for pkg in $split_pkgs; do
        if [ "$pkg" != luci-theme-easywrt ] && ! installed "$pkg"; then
            continue
        fi
        awk -F '\t' -v p="$pkg" '$2 == p { print $1 }' /tmp/owner-all.tsv > /tmp/pkg-files.txt
        [ -s /tmp/pkg-files.txt ] || fail "$pkg owns no files"
        while IFS= read -r rel; do
            # Activation removes the one-shot uci-defaults scripts after running them.
            case "$rel" in
                etc/uci-defaults/97-easywrt-menu-acl|etc/uci-defaults/99-easywrt) continue ;;
            esac
            [ -e "/$rel" ] || [ -L "/$rel" ] || fail "missing owned file /$rel from $pkg"
        done < /tmp/pkg-files.txt
    done
    bundled_optional=0
    while read -r want rel; do
        owner=$(awk -F '\t' -v r="$rel" '$1 == r { print $2 }' /tmp/owner-all.tsv)
        if [ "$phase" = bundled ]; then
            case "$want" in
                easywrt-addon-traffic|easywrt-addon-latency|easywrt-addon-clientid|easywrt-addon-chanai|easywrt-addon-dns-activity|easywrt-addon-history|easywrt-addon-analytics|easywrt-addon-cloud|easywrt-addon-storage|easywrt-addon-sqm|easywrt-addon-vpn|easywrt-addon-multiwan|easywrt-addon-notify|easywrt-addon-parental|easywrt-addon-admins)
                    if [ -n "$owner" ] && [ "$owner" != luci-theme-easywrt ]; then
                        fail "new split file $rel unexpectedly owned by $owner in bundled $bundled_ver"
                    fi
                    continue ;;
            esac
            if grep -qx "$rel" /tmp/new-split-files; then
                [ -z "$owner" ] ||
                    fail "new split file $rel unexpectedly owned by $owner in bundled $bundled_ver"
                continue
            fi
            case " $bundled_missing_optional " in
                *" $rel "*)
                    [ -z "$owner" ] ||
                        fail "bundled $bundled_ver unexpectedly owns $rel (owner: $owner)"
                    continue ;;
            esac
            [ "$owner" = luci-theme-easywrt ] ||
                fail "bundled $bundled_ver does not own $rel (owner: ${owner:-none})"
            bundled_optional=$((bundled_optional + 1))
        elif [ "$phase" = split ]; then
            [ "$owner" = "$want" ] ||
                fail "split ownership wrong for $rel: expected $want, got ${owner:-none}"
        elif installed "$want"; then
            [ "$owner" = "$want" ] ||
                fail "split ownership wrong for $rel: expected $want, got ${owner:-none}"
        else
            [ -z "$owner" ] ||
                fail "removed package $want still owns $rel (owner: $owner)"
        fi
    done < /tmp/optional-manifest
    if [ "$phase" = bundled ]; then
        installed luci-theme-easywrt "$bundled_ver" ||
            fail "bundled $bundled_ver is not installed"
        [ "$bundled_optional" -eq "$bundled_optional_expected" ] ||
            fail "expected bundled $bundled_ver to own $bundled_optional_expected optional files, got $bundled_optional"
        for pkg in $split_addons; do
            if installed "$pkg"; then
                fail "$pkg is still installed in bundled state"
            fi
        done
    else
        installed luci-theme-easywrt "$v20" || fail "core $v20 is not installed"
        if [ "$phase" = split ]; then
            for pkg in $split_addons; do
                installed "$pkg" "$v20" || fail "$pkg $v20 is not installed"
            done
        else
            for pkg in $split_addons; do
                if installed "$pkg"; then
                    installed "$pkg" "$v20" || fail "$pkg is not installed at $v20"
                fi
            done
        fi
        while read -r want rel; do
            if awk -F '\t' -v r="$rel" '$1 == r && $2 == "luci-theme-easywrt" { found = 1 } END { exit !found }' /tmp/owner-all.tsv; then
                fail "core still owns optional file $rel"
            fi
        done < /tmp/optional-manifest
        for rel in etc/easywrt/addons-catalog.json etc/easywrt/addons-catalog.json.sig etc/easywrt/addons.pub; do
            owner=$(awk -F '\t' -v r="$rel" '$1 == r { print $2 }' /tmp/owner-all.tsv)
            if installed easywrt-pilot-catalog; then
                [ "$owner" = easywrt-pilot-catalog ] ||
                    fail "catalog file $rel owner is ${owner:-none}"
            else
                [ -z "$owner" ] ||
                    fail "catalog file $rel still owned by $owner without catalog package"
            fi
        done
    fi
    for f in \
        /etc/config/easywrt-opkg /etc/config/cortex-speedtest-opkg \
        /etc/config/easywrt.apk-new /etc/config/cortex-speedtest.apk-new; do
        [ ! -e "$f" ] || fail "orphan conffile sidecar $f"
    done
    echo "ownership verified: $phase"
}

check_owner_map_same() {
    [ -f /tmp/owner-before.tsv ] || return 0
    owner_map /tmp/owner-after.tsv
    before_hash=$(sort /tmp/owner-before.tsv | sha256sum | awk '{ print $1 }')
    after_hash=$(sort /tmp/owner-after.tsv | sha256sum | awk '{ print $1 }')
    if [ "$before_hash" != "$after_hash" ]; then
        echo "before rollback ownership:"
        sort /tmp/owner-before.tsv | head -40
        echo "after rollback ownership:"
        sort /tmp/owner-after.tsv | head -40
        fail "package file ownership map changed after rollback"
    fi
}

record_r19_hashes() {
    : > /tmp/r19-files.sha256
    while IFS= read -r rel; do
        [ "$rel" = etc/uci-defaults/99-easywrt ] && continue
        sha256sum "/$rel" >> /tmp/r19-files.sha256
    done < /tmp/r19-files.txt
}

check_r19_hashes() {
    if ! sha256sum -c /tmp/r19-files.sha256 >/tmp/hashcheck.log 2>&1; then
        grep -v ': OK$' /tmp/hashcheck.log | head -40
        fail "bundled $bundled_ver file hashes changed after rollback"
    fi
}

check_recovery_assets() {
    installed luci-theme-bootstrap || fail "luci-theme-bootstrap is not installed"
    [ -s /www/luci-static/bootstrap/cascade.css ] || fail "Bootstrap cascade.css missing"
    [ -s /www/luci-static/resources/menu-bootstrap.js ] || fail "Bootstrap menu missing"
    [ -s /usr/share/ucode/luci/template/themes/bootstrap/header.ut ] || fail "Bootstrap header template missing"
    [ -s /usr/share/ucode/luci/template/themes/bootstrap/footer.ut ] || fail "Bootstrap footer template missing"
    [ -x /www/cgi-bin/luci ] || fail "LuCI CGI missing"
    [ "$(uci -q get luci.themes.Bootstrap)" = /luci-static/bootstrap ] ||
        fail "Bootstrap theme registration missing"
    [ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ] ||
        fail "EasyWRT recovery theme is not active"
}

check_state() {
    if ! sha256sum -c /tmp/state.sha256 >/tmp/statecheck.log 2>&1; then
        grep -v ': OK$' /tmp/statecheck.log | head -40
        fail "seeded settings/config/credential files changed"
    fi
    if [ "$preserve_easywrt_config" = 1 ]; then
        [ "$(uci -q get easywrt.update.auto)" = 0 ] || fail "update.auto changed"
    fi
    [ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ] ||
        fail "recovery theme changed"
    [ -s /etc/easywrt-aps/trust-test ] &&
        grep -qx trusted-ap-fingerprint /etc/easywrt-aps/trust-test ||
        fail "AP trust file changed"
    grep -q "option enabled '0'" /etc/config/cortex-speedtest ||
        fail "disabled Speed Test config changed"
    grep -q "option disabled '1'" /etc/config/wireless ||
        fail "disabled wireless flags changed"
    check_recovery_assets
}

check_no_optional_daemons() {
    found=0
    for svc in easywrt-aps cortex-speedtest adguardhome usteer easywrt-analytics easywrt-notify; do
        for f in /etc/rc.d/S*"$svc"; do
            [ -e "$f" ] || continue
            echo "note: $svc enabled after $1 ($f)"
            found=1
        done
    done
    if ps w 2>/dev/null | grep -E 'easywrt-ap-poll|cortex-speedtest|adguardhome|AdGuardHome|usteer|easywrt-analytics\.uc|sbin/easywrt-notify' | grep -v grep >/tmp/daemons.log; then
        cat /tmp/daemons.log
        found=1
    fi
    [ "$found" -eq 0 ] || finding "optional service enabled or running after $1"
}

disable_optional_services() {
    for svc in easywrt-aps cortex-speedtest adguardhome usteer easywrt-analytics easywrt-notify; do
        [ -x "/etc/init.d/$svc" ] || continue
        "/etc/init.d/$svc" stop >/dev/null 2>&1 || :
        "/etc/init.d/$svc" disable >/dev/null 2>&1 || :
    done
}

pkg_control_field() {
    p=$1
    field=$2
    if [ "$pm" = apk ]; then
        apk adbdump "$p" 2>/dev/null | awk -v f="$field" '$1 == f ":" { print $2; exit }'
    else
        d=$(mktemp -d /tmp/preflight-ctl.XXXXXX)
        mkdir -p "$d/ctl"
        if ! gzip -dc "$p" | tar -xf - -C "$d" ./control.tar.gz 2>/dev/null; then
            rm -rf "$d"
            return 1
        fi
        if ! gzip -dc "$d/control.tar.gz" | tar -xf - -C "$d/ctl" 2>/dev/null; then
            rm -rf "$d"
            return 1
        fi
        ctl=$d/ctl/control
        [ -f "$ctl" ] || ctl=$d/ctl/./control
        [ -f "$ctl" ] || { rm -rf "$d"; return 1; }
        awk -v f="$field" 'tolower(substr($0, 1, length(f) + 1)) == tolower(f) ":" { sub("^[^:]*: *", ""); print; exit }' "$ctl"
        rm -rf "$d"
    fi
}

pkg_depends() {
    p=$1
    if [ "$pm" = apk ]; then
        apk adbdump "$p" 2>/dev/null | awk '
            /^  depends:/ { in_deps = 1; next }
            in_deps && /^    - / { sub(/^    - /, ""); print; next }
            in_deps && /^  [^ ]/ { exit }
            in_deps && /^[^ ]/ { exit }
        '
    else
        d=$(mktemp -d /tmp/preflight-ctl.XXXXXX)
        mkdir -p "$d/ctl"
        gzip -dc "$p" | tar -xf - -C "$d" ./control.tar.gz 2>/dev/null || { rm -rf "$d"; return 1; }
        gzip -dc "$d/control.tar.gz" | tar -xf - -C "$d/ctl" 2>/dev/null || { rm -rf "$d"; return 1; }
        ctl=$d/ctl/control
        [ -f "$ctl" ] || ctl=$d/ctl/./control
        [ -f "$ctl" ] || { rm -rf "$d"; return 1; }
        awk -F': *' '$1 == "Depends" { print $2 }' "$ctl" | tr ',' '\n' |
            sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | while IFS= read -r dep; do
                [ -n "$dep" ] && echo "$dep"
            done
        rm -rf "$d"
    fi
}

catval() {
    jsonfilter -i "$1" -e "$2"
}

check_catalog_entry() {
    cat=$1
    key=$2
    path=$3
    if [ "$key" = recovery ]; then
        base='@.recovery'
    else
        base="@.packages['$key']"
    fi
    file=$(catval "$cat" "$base.$ext.file") || return 1
    sha=$(catval "$cat" "$base.$ext.sha256") || return 1
    size=$(catval "$cat" "$base.$ext.size") || return 1
    [ -n "$file" ] && [ -n "$sha" ] && [ -n "$size" ] || {
        echo "guard: catalog missing $key $ext entry"
        return 1
    }
    actual_sha=$(sha256sum "$path" | awk '{ print $1 }')
    actual_size=$(wc -c < "$path" | tr -d ' ')
    [ "$actual_sha" = "$sha" ] || {
        echo "guard: digest mismatch for $key ($path): expected $sha got $actual_sha"
        return 1
    }
    [ "$actual_size" = "$size" ] || {
        echo "guard: size mismatch for $key: expected $size got $actual_size"
        return 1
    }
}

extract_catalog() {
    dest=$1
    rm -rf "$dest"
    mkdir -p "$dest"
    if [ "$pm" = apk ]; then
        if ! apk --allow-untrusted extract --destination "$dest" "$CATALOG_PKG" >/tmp/extract-catalog.log 2>&1; then
            cat /tmp/extract-catalog.log
            return 1
        fi
    else
        mkdir -p "$dest/.outer"
        if ! gzip -dc "$CATALOG_PKG" | tar -xf - -C "$dest/.outer" 2>/tmp/extract-catalog.log; then
            cat /tmp/extract-catalog.log
            return 1
        fi
        if ! gzip -dc "$dest/.outer/data.tar.gz" | tar -xf - -C "$dest" 2>>/tmp/extract-catalog.log; then
            cat /tmp/extract-catalog.log
            return 1
        fi
        rm -rf "$dest/.outer"
    fi
}

guard_cat() {
    catdir=$1
    pub=$catdir/etc/easywrt/addons.pub
    cat=$catdir/etc/easywrt/addons-catalog.json
    sig=$catdir/etc/easywrt/addons-catalog.json.sig
    [ -s "$pub" ] || { echo "guard: missing catalog key"; return 1; }
    [ -s "$cat" ] || { echo "guard: missing catalog"; return 1; }
    [ -s "$sig" ] || { echo "guard: missing catalog signature"; return 1; }
    if ! usign -V -p "$pub" -m "$cat" -x "$sig" >/tmp/usign.log 2>&1; then
        echo "guard: catalog signature invalid"
        cat /tmp/usign.log
        return 1
    fi
    core_ver=$(catval "$cat" '@.core') || { echo "guard: catalog core missing"; return 1; }
    [ -n "$core_ver" ] || { echo "guard: catalog core missing"; return 1; }
    [ "$core_ver" = "$v20" ] || {
        echo "guard: catalog core $core_ver incompatible with staged $v20"
        return 1
    }
    staged_specs="luci-theme-easywrt:$CORE_PKG easywrt-wifi:$WIFI_PKG easywrt-multiap:$MULTIAP_PKG easywrt-addon-speedtest:$SPEEDTEST_PKG easywrt-addon-adguard:$ADGUARD_PKG easywrt-addon-usteer:$USTEER_PKG easywrt-addon-traffic:$TRAFFIC_PKG easywrt-addon-latency:$LATENCY_PKG easywrt-addon-clientid:$CLIENTID_PKG easywrt-addon-chanai:$CHANAI_PKG easywrt-addon-dns-activity:$DNS_ACTIVITY_PKG easywrt-addon-history:$HISTORY_PKG easywrt-addon-analytics:$ANALYTICS_PKG easywrt-addon-cloud:$CLOUD_PKG easywrt-addon-storage:$STORAGE_PKG easywrt-addon-sqm:$SQM_PKG easywrt-addon-vpn:$VPN_PKG easywrt-addon-multiwan:$MULTIWAN_PKG easywrt-addon-notify:$NOTIFY_PKG easywrt-addon-parental:$PARENTAL_PKG easywrt-addon-admins:$ADMINS_PKG easywrt-pilot-catalog:$CATALOG_PKG"
    for spec in $staged_specs; do
        name=${spec%%:*}
        path=${spec#*:}
        [ -f "$path" ] || { echo "guard: missing staged $name ($path)"; return 1; }
        ver=$(pkg_control_field "$path" version) || {
            echo "guard: cannot read version of $name"
            return 1
        }
        [ "$ver" = "$core_ver" ] || {
            echo "guard: $name version $ver != catalog core $core_ver"
            return 1
        }
    done
    staged_names="$split_pkgs"
    for spec in $staged_specs; do
        name=${spec%%:*}
        path=${spec#*:}
        for dep in $(pkg_depends "$path"); do
            dep=${dep%%[<>=]*}
            case " $staged_names " in
                *" $dep "*) continue ;;
            esac
            if ! installed "$dep"; then
                echo "guard: missing dependency $dep for $name"
                return 1
            fi
        done
    done
    check_catalog_entry "$cat" recovery "$CORE_PKG" || return 1
    for spec in \
        "speedtest:$SPEEDTEST_PKG" \
        "adguard:$ADGUARD_PKG" \
        "usteer:$USTEER_PKG" \
        "wifi:$WIFI_PKG" \
        "multiap:$MULTIAP_PKG" \
        "traffic:$TRAFFIC_PKG" \
        "latency:$LATENCY_PKG" \
        "clientid:$CLIENTID_PKG" \
        "chanai:$CHANAI_PKG" \
        "dns-activity:$DNS_ACTIVITY_PKG" \
        "history:$HISTORY_PKG" \
        "analytics:$ANALYTICS_PKG" \
        "cloud:$CLOUD_PKG" \
        "storage:$STORAGE_PKG" \
        "sqm:$SQM_PKG" \
        "vpn:$VPN_PKG" "multiwan:$MULTIWAN_PKG" "notify:$NOTIFY_PKG" "parental:$PARENTAL_PKG" "admins:$ADMINS_PKG"; do
        key=${spec%%:*}
        path=${spec#*:}
        check_catalog_entry "$cat" "$key" "$path" || return 1
    done
    echo "guard: catalog signature, digests, versions and dependencies verified"
    return 0
}

preflight() {
    extract_catalog /tmp/preflight/cat || { echo "guard: cannot extract staged catalog package"; return 1; }
    guard_cat /tmp/preflight/cat
}

verify_installed_catalog() {
    [ -s /etc/easywrt/addons.pub ] || fail "installed catalog key missing"
    [ -s /etc/easywrt/addons-catalog.json ] || fail "installed catalog missing"
    [ -s /etc/easywrt/addons-catalog.json.sig ] || fail "installed catalog signature missing"
    run usign -V -p /etc/easywrt/addons.pub -m /etc/easywrt/addons-catalog.json \
        -x /etc/easywrt/addons-catalog.json.sig
    for key in speedtest adguard usteer wifi multiap traffic latency clientid \
        chanai dns-activity history analytics cloud storage sqm vpn multiwan notify parental admins; do
        base="@.packages['$key'].$ext"
        file=$(catval /etc/easywrt/addons-catalog.json "$base.file") ||
            fail "installed catalog missing $key $ext file"
        sha=$(catval /etc/easywrt/addons-catalog.json "$base.sha256") ||
            fail "installed catalog missing $key digest"
        size=$(catval /etc/easywrt/addons-catalog.json "$base.size") ||
            fail "installed catalog missing $key size"
        path="/etc/easywrt/addons/$file"
        [ -f "$path" ] || fail "installed catalog artifact missing: $path"
        [ "$(sha256sum "$path" | awk '{ print $1 }')" = "$sha" ] ||
            fail "installed catalog artifact digest mismatch: $path"
        [ "$(wc -c < "$path" | tr -d ' ')" = "$size" ] ||
            fail "installed catalog artifact size mismatch: $path"
    done
    base="@.recovery.$ext"
    file=$(catval /etc/easywrt/addons-catalog.json "$base.file") ||
        fail "installed catalog missing recovery file"
    sha=$(catval /etc/easywrt/addons-catalog.json "$base.sha256") ||
        fail "installed catalog missing recovery digest"
    size=$(catval /etc/easywrt/addons-catalog.json "$base.size") ||
        fail "installed catalog missing recovery size"
    path="/etc/easywrt/addons/$file"
    [ -f "$path" ] || fail "installed recovery artifact missing: $path"
    [ "$(sha256sum "$path" | awk '{ print $1 }')" = "$sha" ] ||
        fail "installed recovery artifact digest mismatch: $path"
    [ "$(wc -c < "$path" | tr -d ' ')" = "$size" ] ||
        fail "installed recovery artifact size mismatch: $path"
    echo "installed catalog usign signature and artifact digests verified"
}

assert_r19_intact() {
    installed luci-theme-easywrt "$bundled_ver" || fail "bundled $bundled_ver is not installed"
    [ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ] ||
        fail "bundled $bundled_ver theme unavailable"
    check_state
}

check_bundled_migration_source() {
    if [ ! -f /etc/config/cortex-speedtest ] || [ ! -x /usr/libexec/easywrt-services ]; then
        echo "guard: bundled $bundled_ver uses the pre-cortex 1.0.0 layout (no cortex configs/services); split migration requires 1.1.0-r1 or newer"
        return 1
    fi
    return 0
}

install_bundled() {
    if [ "$pm" = apk ]; then
        run apk --no-network add --force-non-repository --allow-untrusted "$bundled_pkg"
    else
        run opkg install "$bundled_pkg"
    fi
    installed luci-theme-easywrt "$bundled_ver" || fail "bundled $bundled_ver install failed"
}

remove_all_easywrt() {
    addons=
    for pkg in $split_remove_order; do
        if installed "$pkg"; then
            addons="$addons $pkg"
        fi
    done
    if [ "$pm" = apk ]; then
        if [ -n "$addons" ]; then
            # shellcheck disable=SC2086
            run apk --no-network del $addons
        fi
        if installed luci-theme-easywrt; then
            run apk --no-network del luci-theme-easywrt
        fi
    else
        if [ -n "$addons" ]; then
            # shellcheck disable=SC2086
            run opkg remove $addons
        fi
        if installed luci-theme-easywrt; then
            run opkg remove luci-theme-easywrt
        fi
    fi
    clean_sidecars
    # Reset leftover test fixture sidecars between independent older-release scenarios.
    rm -f /etc/config/easywrt-opkg.backup /etc/config/cortex-speedtest-opkg.backup \
        /etc/config/cortex-chanai-opkg.backup /etc/config/cortex-latency-opkg.backup
    rm -f /etc/config/easywrt /etc/config/cortex-speedtest \
        /etc/config/cortex-chanai /etc/config/cortex-latency
    for pkg in $split_pkgs; do
        if installed "$pkg"; then
            fail "$pkg still installed after reset"
        fi
    done
    echo "removed previous EasyWRT packages for clean older-release path"
}

prepare_migration_stage() {
    migrate_stage=/tmp/stage-r20-$bundled_ver
    rm -rf "$migrate_stage"
    if ! /bin/sh "$helper" stage --artifacts /r20 --stage "$migrate_stage" \
        --mode full --bundled "$bundled_pkg" --pm "$pm" >/tmp/stage.log 2>&1; then
        cat /tmp/stage.log
        fail "guarded migration stage failed for bundled $bundled_ver"
    fi
    cat /tmp/stage.log
    echo "guarded migration staged split $v20 with bundled $bundled_ver rollback package"
}

seed_state() {
    if [ "$preserve_easywrt_config" = 1 ]; then
        if [ ! -f /etc/config/easywrt ]; then
            cat > /etc/config/easywrt <<'EOF'
config update 'update'
	option auto '1'
EOF
        fi
        uci -q set easywrt.update.auto='0' || fail "seed: could not set update.auto"
        uci -q get easywrt.onboarding >/dev/null 2>&1 || uci -q set easywrt.onboarding=onboarding || fail "seed: could not create onboarding section"
        uci -q set easywrt.onboarding.state='complete' || fail "seed: could not set onboarding state"
        uci -q set easywrt.onboarding.step='9' || fail "seed: could not set onboarding step"
        uci commit easywrt || fail "seed: could not commit easywrt config"
    fi
    [ -f /etc/config/cortex-speedtest ] || fail "seed: cortex-speedtest config missing"
    sed -i "s/option enabled '1'/option enabled '0'/" /etc/config/cortex-speedtest || fail "seed: could not update speedtest config"
    printf '\n# migration-preserve\n' >> /etc/config/cortex-speedtest
    cat > /etc/config/wireless <<'EOF'
config wifi-device 'radio0'
	option type 'mac80211'
	option disabled '1'

config wifi-iface 'default_radio0'
	option device 'radio0'
	option network 'lan'
	option mode 'ap'
	option ssid 'preserve-me'
	option disabled '1'
EOF
    if [ ! -f /etc/config/dhcp ]; then
        cat > /etc/config/dhcp <<'EOF'
config dnsmasq 'main'
	option domainneeded '1'
	option localservice '1'
EOF
    fi
    printf '\n# migration-preserve\n' >> /etc/config/dhcp
    mkdir -p /etc/adguardhome /etc/easywrt-aps
    cat > /etc/adguardhome/adguardhome.yaml <<'EOF'
users:
  - name: admin
    password: $2y$10$migration-preserve-credential
filtering:
  protection_enabled: true
EOF
    printf 'trusted-ap-fingerprint\n' > /etc/easywrt-aps/trust-test
    disable_optional_services
    : > /tmp/seed-disabled-services
    for svc in easywrt-aps cortex-speedtest adguardhome usteer easywrt-analytics easywrt-notify; do
        [ -x "/etc/init.d/$svc" ] || continue
        ls /etc/rc.d/S*"$svc" >/dev/null 2>&1 || echo "$svc" >> /tmp/seed-disabled-services
    done
}

record_state() {
    if [ "$preserve_easywrt_config" = 1 ]; then
        sha256sum /etc/config/easywrt /etc/config/cortex-speedtest \
            /etc/config/wireless /etc/config/dhcp \
            /etc/adguardhome/adguardhome.yaml > /tmp/state.sha256
    else
        sha256sum /etc/config/cortex-speedtest \
            /etc/config/wireless /etc/config/dhcp \
            /etc/adguardhome/adguardhome.yaml > /tmp/state.sha256
    fi
}

migrate_split() {
    prepare_migration_stage
    echo "migrating bundled $bundled_ver -> split $v20 through guarded staged wrapper..."
    if ! /bin/sh "$helper" apply --stage "$migrate_stage" --confirm \
        --pm "$pm" >/tmp/migrate.log 2>&1; then
        cat /tmp/migrate.log
        fail "guarded migration apply failed"
    fi
    cat /tmp/migrate.log
    installed luci-theme-easywrt "$v20" || fail "core $v20 not installed after migration"
    sha256sum -c /tmp/state.sha256 >/tmp/statecheck.log 2>&1 || {
        grep -v ': OK$' /tmp/statecheck.log | head -40
        fail "state changed during migration"
    }
    verify_ownership split
    verify_installed_catalog
    check_state
    check_no_optional_daemons migration
}

rollback_bundled() {
    [ -n "$migrate_stage" ] || fail "no staged migration available for rollback"
    echo "rolling back split $v20 -> bundled $bundled_ver through guarded staged wrapper..."
    if ! /bin/sh "$helper" rollback-bundled --stage "$migrate_stage" \
        --confirm --pm "$pm" >/tmp/rollback.log 2>&1; then
        cat /tmp/rollback.log
        fail "guarded rollback to bundled $bundled_ver failed"
    fi
    cat /tmp/rollback.log
    echo "note: supported rollback used guarded staged wrapper; OPKG --force-downgrade runs only inside the wrapper, direct native downgrades are unguarded"
    for pkg in $split_addons; do
        if installed "$pkg"; then
            fail "$pkg still installed after add-on removal"
        fi
    done
    installed luci-theme-easywrt "$bundled_ver" || fail "bundled $bundled_ver not installed after rollback"
    sha256sum -c /tmp/state.sha256 >/tmp/statecheck.log 2>&1 || {
        grep -v ': OK$' /tmp/statecheck.log | head -40
        fail "state changed during rollback"
    }
    verify_ownership bundled
    check_r19_hashes
    check_owner_map_same
    check_state
    [ ! -e /etc/easywrt/addons-catalog.json ] || fail "catalog still present after rollback"
    [ ! -e /etc/easywrt/addons.pub ] || fail "catalog key still present after rollback"
    check_no_optional_daemons rollback
}

# --- Scenario 1: install published bundled r19 and seed existing state ---
echo "=== scenario: seed bundled r19 ==="
[ ! -e /etc/config/easywrt ]
install_bundled
check_recovery_assets
owner_map /tmp/owner-before.tsv
verify_ownership bundled
seed_state
record_state
owner_map /tmp/owner-before.tsv
awk -F '\t' '$2 == "luci-theme-easywrt" { print $1 }' /tmp/owner-before.tsv | sort > /tmp/r19-files.txt
record_r19_hashes
installed luci-theme-easywrt "$bundled_ver" || fail "bundled $bundled_ver not installed"
[ "$(uci -q get easywrt.onboarding.state)" = complete ] || fail "onboarding seed failed"
[ "$(uci -q get easywrt.update.auto)" = 0 ] || fail "update.auto seed failed"
grep -q "option enabled '0'" /etc/config/cortex-speedtest || fail "speedtest seed failed"
grep -q "option disabled '1'" /etc/config/wireless || fail "wireless seed failed"
echo "EASYWRT_SCENARIO seed PASS"

# --- Scenario 2: guard failures refuse before replacing bundled r19 ---
echo "=== scenario: guard failures ==="
CORE_PKG=/r20-core.$ext
WIFI_PKG=/r20-wifi.$ext
MULTIAP_PKG=/r20-multiap.$ext
SPEEDTEST_PKG=/r20-speedtest.$ext
ADGUARD_PKG=/r20-adguard.$ext
USTEER_PKG=/r20-usteer.$ext
TRAFFIC_PKG=/r20-traffic.$ext
LATENCY_PKG=/r20-latency.$ext
CLIENTID_PKG=/r20-clientid.$ext
CHANAI_PKG=/r20-chanai.$ext
DNS_ACTIVITY_PKG=/r20-dns-activity.$ext
HISTORY_PKG=/r20-history.$ext
ANALYTICS_PKG=/r20-analytics.$ext
CLOUD_PKG=/r20-cloud.$ext
STORAGE_PKG=/r20-storage.$ext
SQM_PKG=/r20-sqm.$ext
PARENTAL_PKG=/r20-parental.$ext
VPN_PKG=/r20-vpn.$ext
MULTIWAN_PKG=/r20-multiwan.$ext
NOTIFY_PKG=/r20-notify.$ext
ADMINS_PKG=/r20-admins.$ext
CATALOG_PKG=/r20-catalog.$ext

preflight >/tmp/preflight-ok.log 2>&1 || { cat /tmp/preflight-ok.log; fail "valid staged set failed preflight"; }
cat /tmp/preflight-ok.log
if ! /bin/sh "$helper" preflight --artifacts /r20 --mode full --bundled "$bundled_pkg" \
    --pm "$pm" >/tmp/helper-preflight.log 2>&1; then
    cat /tmp/helper-preflight.log
    fail "guarded wrapper preflight failed for bundled $bundled_ver"
fi
cat /tmp/helper-preflight.log
echo "valid staged set passed preflight guard"

rm -rf /tmp/guard-tamper
cp -R /tmp/preflight/cat /tmp/guard-tamper
printf '\n' >> /tmp/guard-tamper/etc/easywrt/addons-catalog.json
if guard_cat /tmp/guard-tamper >/tmp/guard-test.log 2>&1; then
    fail "guard accepted tampered catalog signature"
fi
cat /tmp/guard-test.log
assert_r19_intact

rm -rf /tmp/guard-nokey
cp -R /tmp/preflight/cat /tmp/guard-nokey
rm -f /tmp/guard-nokey/etc/easywrt/addons.pub
if guard_cat /tmp/guard-nokey >/tmp/guard-test.log 2>&1; then
    fail "guard accepted missing catalog key"
fi
cat /tmp/guard-test.log
assert_r19_intact

saved=$SPEEDTEST_PKG
SPEEDTEST_PKG=/baddigest-speedtest.$ext
if guard_cat /tmp/preflight/cat >/tmp/guard-test.log 2>&1; then
    SPEEDTEST_PKG=$saved
    fail "guard accepted digest mismatch"
fi
SPEEDTEST_PKG=$saved
cat /tmp/guard-test.log
grep -q 'digest mismatch' /tmp/guard-test.log || fail "digest guard did not report digest mismatch"
assert_r19_intact

saved=$WIFI_PKG
WIFI_PKG=/baddep-wifi.$ext
if guard_cat /tmp/preflight/cat >/tmp/guard-test.log 2>&1; then
    WIFI_PKG=$saved
    fail "guard accepted missing dependency"
fi
WIFI_PKG=$saved
cat /tmp/guard-test.log
grep -q 'missing dependency' /tmp/guard-test.log || fail "dependency guard did not report missing dependency"
assert_r19_intact

if [ "$pm" = apk ]; then
    if apk --no-network add --force-non-repository --allow-untrusted \
        /baddep-wifi.$ext >/tmp/native-guard.log 2>&1; then
        fail "APK accepted package with missing dependency"
    fi
else
    if opkg install /baddep-wifi.$ext >/tmp/native-guard.log 2>&1; then
        fail "OPKG accepted package with missing dependency"
    fi
fi
cat /tmp/native-guard.log | tail -10
if installed easywrt-wifi; then
    fail "bad-dependency test package was installed"
fi
assert_r19_intact
verify_ownership bundled
echo "EASYWRT_SCENARIO guards PASS"

# --- Scenario 3: migrate bundled r19 -> split r20 ---
echo "=== scenario: migrate ==="
scenario_findings=$findings
preflight >/tmp/preflight-ok.log 2>&1 || { cat /tmp/preflight-ok.log; fail "preflight failed before migration"; }
cat /tmp/preflight-ok.log
migrate_split
if [ "$findings" -eq "$scenario_findings" ]; then
    echo "EASYWRT_SCENARIO migrate PASS"
else
    echo "EASYWRT_SCENARIO migrate FINDINGS"
fi

# --- Scenario 4: rollback split r20 -> bundled r19 ---
echo "=== scenario: rollback ==="
scenario_findings=$findings
rollback_bundled
if [ "$findings" -eq "$scenario_findings" ]; then
    echo "EASYWRT_SCENARIO rollback PASS"
else
    echo "EASYWRT_SCENARIO rollback FINDINGS"
fi

# --- Scenario 5: repeated migration/rollback with onboarding marker absent ---
echo "=== scenario: repeated migration/rollback, onboarding absent ==="
scenario_findings=$findings
uci -q delete easywrt.onboarding || :
uci commit easywrt
if uci -q get easywrt.onboarding.state >/dev/null 2>&1; then
    fail "could not remove onboarding section for absence test"
fi
record_state
record_r19_hashes
disable_optional_services
preflight >/tmp/preflight-ok.log 2>&1 || { cat /tmp/preflight-ok.log; fail "preflight failed before repeated migration"; }
migrate_split
if uci -q get easywrt.onboarding.state >/dev/null 2>&1; then
    fail "migration created onboarding state on an existing install without a marker"
fi
echo "onboarding marker remained absent during repeated migration"
rollback_bundled
if uci -q get easywrt.onboarding.state >/dev/null 2>&1; then
    fail "rollback created onboarding state on an existing install without a marker"
fi
if [ "$findings" -eq "$scenario_findings" ]; then
    echo "EASYWRT_SCENARIO repeat PASS"
else
    echo "EASYWRT_SCENARIO repeat FINDINGS"
fi

# --- Scenario 6: refused core-only migration and recovery from interrupted native core-only ---
echo "=== scenario: partial migration core only ==="
scenario_findings=$findings
rm -rf /tmp/stage-r20-partial
if /bin/sh "$helper" stage --artifacts /r20 --stage /tmp/stage-r20-partial \
    --mode core --bundled "$bundled_pkg" --pm "$pm" >/tmp/partial-refuse.log 2>&1; then
    fail "guarded migration accepted core-only from bundled $bundled_ver"
fi
cat /tmp/partial-refuse.log
grep -q 'requires --mode full' /tmp/partial-refuse.log ||
    fail "core-only refusal did not explain full-set requirement"
[ ! -e /tmp/stage-r20-partial ] || fail "refused core-only migration left staging directory"
assert_r19_intact
verify_ownership bundled
echo "guarded migration refused core-only from bundled before mutation"
prepare_migration_stage
disable_optional_services
if [ "$pm" = apk ]; then
    run apk --no-network add --force-non-repository --allow-untrusted /r20-core.apk
else
    run opkg install /r20-core.ipk
fi
installed luci-theme-easywrt "$v20" || fail "partial split core install failed"
echo "EASYWRT_INTERRUPTED: unguarded native core-only install left an interrupted partial split state"
[ ! -e /usr/libexec/easywrt-ap-poll ] || fail "optional multiap file survived core-only install"
[ ! -e /usr/share/luci/menu.d/easywrt-wifi.json ] || fail "optional wifi menu survived core-only install"
[ ! -e /www/luci-static/resources/cortex/speedtest.js ] || fail "optional speedtest file survived core-only install"
clean_sidecars
verify_ownership split-partial
[ -s /etc/easywrt-aps/trust-test ] &&
    grep -qx trusted-ap-fingerprint /etc/easywrt-aps/trust-test ||
    fail "AP trust file changed during partial migration"
if ! sha256sum -c /tmp/state.sha256 >/tmp/statecheck.log 2>&1; then
    grep -v ': OK$' /tmp/statecheck.log | head -40
    if [ "$pm" = opkg ] && [ ! -e /etc/config/cortex-speedtest ] &&
        [ -f /etc/config/cortex-speedtest-opkg.backup ]; then
        expected=$(awk '$2 == "/etc/config/cortex-speedtest" { print $1 }' /tmp/state.sha256)
        actual=$(sha256sum /etc/config/cortex-speedtest-opkg.backup | awk '{ print $1 }')
        [ -n "$expected" ] && [ "$expected" = "$actual" ] ||
            fail "OPKG backup sidecar did not preserve Speed Test settings"
        echo "EASYWRT_UNGUARDED: direct native OPKG core-only install moved the preserved Speed Test conffile to its -opkg.backup sidecar; guarded migration refuses core-only and rollback recovers settings"
    else
        fail "partial core-only migration changed seeded state"
    fi
fi
echo "partial core-only migration left split core installed without optional files"
rollback_bundled
if ! sha256sum -c /tmp/state.sha256 >/tmp/statecheck.log 2>&1; then
    grep -v ': OK$' /tmp/statecheck.log | head -40
    finding "rollback after partial core-only migration did not restore seeded state"
fi
if ! sha256sum -c /tmp/r19-files.sha256 >/tmp/hashcheck.log 2>&1; then
    grep -v ': OK$' /tmp/hashcheck.log | head -40
    finding "rollback after partial core-only migration did not restore all bundled r19 files"
fi
verify_ownership bundled
check_recovery_assets
if [ "$findings" -eq "$scenario_findings" ]; then
    echo "EASYWRT_SCENARIO partial PASS"
else
    echo "EASYWRT_SCENARIO partial FINDINGS"
fi

# --- Scenario 7: interruption/recovery after failed guard and interrupted rollback ---
echo "=== scenario: interruption and recovery ==="
scenario_findings=$findings
preflight >/tmp/preflight-ok.log 2>&1 || { cat /tmp/preflight-ok.log; fail "preflight failed before interruption scenario"; }
rm -rf /tmp/int-guard-tamper
cp -R /tmp/preflight/cat /tmp/int-guard-tamper
printf '\n' >> /tmp/int-guard-tamper/etc/easywrt/addons-catalog.json
if guard_cat /tmp/int-guard-tamper >/tmp/guard-test.log 2>&1; then
    fail "guard accepted tampered catalog during interruption scenario"
fi
cat /tmp/guard-test.log
assert_r19_intact
verify_ownership bundled
echo "interruption: failed preflight left bundled $bundled_ver intact"
preflight >/tmp/preflight-ok.log 2>&1 || { cat /tmp/preflight-ok.log; fail "preflight failed before interrupted-rollback setup"; }
migrate_split
if [ "$pm" = apk ]; then
    run apk --no-network del easywrt-addon-usteer
else
    run opkg remove easywrt-addon-usteer
fi
if installed easywrt-addon-usteer; then
    fail "easywrt-addon-usteer still installed after simulated interrupted rollback"
fi
echo "EASYWRT_INTERRUPTED: rollback interrupted after removing easywrt-addon-usteer"
clean_sidecars
verify_ownership split-partial
check_state
verify_installed_catalog
echo "interrupted rollback left remaining split packages consistent and usable"
if [ "$pm" = apk ]; then
    run apk --no-network add --force-non-repository --allow-untrusted "$USTEER_PKG"
else
    run opkg install "$USTEER_PKG"
fi
installed easywrt-addon-usteer "$v20" || fail "could not reinstall easywrt-addon-usteer to recover split state"
clean_sidecars
verify_ownership split
check_state
verify_installed_catalog
check_no_optional_daemons "interrupted rollback recovery"
echo "recovered usable split state by reinstalling removed add-on"
rollback_bundled
if [ "$findings" -eq "$scenario_findings" ]; then
    echo "EASYWRT_SCENARIO interrupted PASS"
else
    echo "EASYWRT_SCENARIO interrupted FINDINGS"
fi

# --- Scenario 8: published older bundled releases -> split r20 -> rollback ---
# r1 and r6 are 1.1.0 artifacts with cortex configs/services; they predate the
# split menu/ACL files and some optional features, so ownership checks list the
# files each bundled release is expected to be missing.
for older_rel in 1 6 15 16 17 18; do
    echo "=== scenario: older bundled r$older_rel -> split $v20 ==="
    scenario_findings=$findings
    bundled_ver=1.1.0-r$older_rel
    bundled_pkg=/r$older_rel-core.$ext
    case "$older_rel" in
        1)
            bundled_optional_expected=13
            bundled_missing_optional="etc/init.d/easywrt-aps usr/libexec/easywrt-ap-poll usr/libexec/easywrt-ap-report.uc usr/share/easywrt/ap-enroll.sh usr/share/easywrt/ap-revoke.sh usr/share/rpcd/acl.d/easywrt-aps.json usr/share/rpcd/ucode/easywrt-aps.uc www/luci-static/resources/cortex/accesspoints.js www/luci-static/resources/view/cortex/set/accesspoints.js usr/libexec/easywrt-adguard-account usr/share/rpcd/acl.d/easywrt-protection.json usr/share/rpcd/ucode/easywrt-protection.uc usr/share/ucode/cortex/blocking.uc www/luci-static/resources/view/cortex/set/protection.js usr/share/rpcd/acl.d/easywrt-profiles.json www/luci-static/resources/cortex/profiles.js www/luci-static/resources/cortex/steering-form.css www/luci-static/resources/view/cortex/set/profiles.js"
            ;;
        6)
            bundled_optional_expected=27
            bundled_missing_optional="usr/libexec/easywrt-adguard-account usr/share/ucode/cortex/blocking.uc www/luci-static/resources/cortex/profiles.js www/luci-static/resources/cortex/steering-form.css"
            ;;
        15|16|17)
            bundled_optional_expected=29
            bundled_missing_optional="www/luci-static/resources/cortex/profiles.js www/luci-static/resources/cortex/steering-form.css"
            ;;
        18)
            bundled_optional_expected=31
            bundled_missing_optional=
            ;;
    esac
    preserve_easywrt_config=0
    remove_all_easywrt
    install_bundled
    check_recovery_assets
    verify_ownership bundled
    seed_state
    record_state
    owner_map /tmp/owner-before.tsv
    awk -F '\t' '$2 == "luci-theme-easywrt" { print $1 }' /tmp/owner-before.tsv | sort > /tmp/r19-files.txt
    record_r19_hashes
    echo "note: published bundled r$older_rel does not ship /etc/config/easywrt; preserving its existing settings and AP trust"
    if ! /bin/sh "$helper" preflight --artifacts /r20 --mode full --bundled "$bundled_pkg" \
        --pm "$pm" >/tmp/source-guard.log 2>&1; then
        cat /tmp/source-guard.log
        fail "published bundled r$older_rel unexpectedly failed guarded migration preflight"
    fi
    cat /tmp/source-guard.log
    preflight >/tmp/preflight-ok.log 2>&1 || { cat /tmp/preflight-ok.log; fail "preflight failed for older r$older_rel"; }
    cat /tmp/preflight-ok.log
    rm -rf /tmp/older-guard-tamper
    cp -R /tmp/preflight/cat /tmp/older-guard-tamper
    printf '\n' >> /tmp/older-guard-tamper/etc/easywrt/addons-catalog.json
    if guard_cat /tmp/older-guard-tamper >/tmp/guard-test.log 2>&1; then
        fail "guard accepted tampered catalog on older r$older_rel"
    fi
    cat /tmp/guard-test.log
    assert_r19_intact
    echo "older r$older_rel: failed preflight left original bundled release intact"
    preflight >/tmp/preflight-ok.log 2>&1 || { cat /tmp/preflight-ok.log; fail "preflight failed before older r$older_rel migration"; }
    migrate_split
    rollback_bundled
    if [ "$findings" -eq "$scenario_findings" ]; then
        echo "EASYWRT_SCENARIO older-r$older_rel PASS"
    else
        echo "EASYWRT_SCENARIO older-r$older_rel FINDINGS"
    fi
done

# --- Scenario 9: unsupported legacy 1.0.0-r3 is refused explicitly ---
echo "=== scenario: unsupported legacy bundled 1.0.0-r3 ==="
bundled_ver=1.0.0-r3
bundled_pkg=/r3-core.$ext
preserve_easywrt_config=0
remove_all_easywrt
install_bundled
check_recovery_assets
[ -f /www/luci-static/resources/view/easywrt.js ] ||
    fail "legacy r3 package layout was not detected"
[ ! -e /etc/config/cortex-speedtest ] ||
    fail "legacy r3 unexpectedly ships cortex-speedtest config"
[ ! -x /usr/libexec/easywrt-services ] ||
    fail "legacy r3 unexpectedly ships easywrt-services"
cat > /etc/config/wireless <<'EOF'
config wifi-device 'radio0'
	option type 'mac80211'
	option disabled '1'
EOF
mkdir -p /etc/adguardhome /etc/easywrt-aps
printf 'trusted-ap-fingerprint\n' > /etc/easywrt-aps/trust-test
sha256sum /etc/config/wireless /etc/easywrt-aps/trust-test > /tmp/legacy-state.sha256
if /bin/sh "$helper" preflight --artifacts /r20 --mode full --bundled "$bundled_pkg" \
    --pm "$pm" >/tmp/source-guard.log 2>&1; then
    fail "legacy r3 unexpectedly passed guarded migration preflight"
fi
cat /tmp/source-guard.log
grep -q 'pre-cortex 1.0.0 layout' /tmp/source-guard.log ||
    fail "legacy r3 guard did not explain unsupported layout"
rm -rf /tmp/stage-legacy
if /bin/sh "$helper" stage --artifacts /r20 --stage /tmp/stage-legacy \
    --mode full --bundled "$bundled_pkg" --pm "$pm" >/tmp/legacy-migrate.log 2>&1; then
    fail "legacy r3 migration unexpectedly proceeded"
fi
cat /tmp/legacy-migrate.log
grep -q 'not a supported migration source' /tmp/legacy-migrate.log ||
    fail "legacy r3 migration refusal was not explicit"
[ ! -e /tmp/stage-legacy ] || fail "legacy r3 refusal left staging directory"
installed luci-theme-easywrt 1.0.0-r3 || fail "legacy r3 was removed by refused migration"
for pkg in $split_addons; do
    if installed "$pkg"; then
        fail "legacy r3 refusal installed $pkg"
    fi
done
sha256sum -c /tmp/legacy-state.sha256 >/tmp/legacy-statecheck.log 2>&1 || {
    grep -v ': OK$' /tmp/legacy-statecheck.log | head -40
    fail "legacy r3 refusal changed existing settings or AP trust"
}
check_recovery_assets
echo "EASYWRT_UNSUPPORTED: published bundled 1.0.0-r3 uses the pre-cortex layout (no cortex configs/services) and is refused as a split-migration source; migration requires 1.1.0-r1 or newer"
echo "EASYWRT_SCENARIO unsupported-r3 PASS"

if [ "$findings" -gt 0 ]; then
    echo "EASYWRT_MIGRATION_FINDINGS $findings"
    trap - EXIT
    echo "EASYWRT_FAIL EASYWRT_MIGRATION_FAIL"
    exit 1
fi
trap - EXIT
echo "EASYWRT_PASS EASYWRT_MIGRATION_PASS"
