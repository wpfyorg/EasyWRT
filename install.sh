#!/bin/sh
# Run over SSH on persistent OpenWrt. No firmware or board changes.
set -eu

version=1.1.0-r19
if [ "${1:-}" = --version ]; then
    echo "$version"
    exit 0
fi

fail() { echo "EasyWRT: $*" >&2; exit 1; }

installed() {
    if [ "$pm" = apk ]; then
        apk info -e "$1" >/dev/null 2>&1
    else
        opkg status "$1" | grep -q '^Status: .* installed$'
    fi
}

core_packages='ucode-mod-uloop ucode-mod-socket ucode-mod-rtnl ucode-mod-digest ucode-mod-nl80211 curl ca-bundle'
feeds_refreshed=0

missing_packages() {
    missing=
    for pkg in "$@"; do
        installed "$pkg" || missing="${missing:+$missing }$pkg"
    done
    printf '%s' "$missing"
}

feature_packages() {
    case "$1" in
        live) echo 'ucode-mod-uloop' ;;
        clients) echo 'ucode-mod-socket ucode-mod-uloop ucode-mod-rtnl ucode-mod-digest' ;;
        activity) echo 'nlbwmon luci-app-nlbwmon' ;;
        history) echo 'luci-app-statistics rrdtool1 collectd-mod-interface collectd-mod-rrdtool' ;;
        measurements) echo 'ucode-mod-socket curl' ;;
        channels) echo 'ucode-mod-uloop ucode-mod-nl80211' ;;
        adguard) echo 'adguardhome ucode-mod-socket curl' ;;
        adguard_signin) echo 'python3-light python3-bcrypt coreutils-stat' ;;
    esac
}

feature_label() {
    case "$1" in
        live) echo 'Live traffic stream' ;;
        clients) echo 'Client identification' ;;
        activity) echo 'Activity and Data Usage' ;;
        history) echo 'Historical throughput' ;;
        measurements) echo 'Speed tests and latency' ;;
        channels) echo 'Channel AI' ;;
        adguard) echo 'AdGuard Home connection' ;;
        adguard_signin) echo 'AdGuard Home router sign-in' ;;
    esac
}

feature_summary() {
    report=
    if command -v ubus >/dev/null 2>&1; then
        report=$(ubus call easywrt dependencies 2>/dev/null) || report=
    fi
    compact=$(printf '%s' "$report" | tr -d '\r\n\t ')
    report_ok=0
    case "$compact" in *'"missing"'*'{'*) report_ok=1 ;; esac
    unavailable=0
    for feature in live clients activity history measurements channels; do
        case "$compact" in
            *"\"$feature\":"*) report_has=1 ;;
            *) report_has=0 ;;
        esac
        if [ "$report_ok" = 1 ] && [ "$report_has" = 1 ]; then
            missing=$(printf '%s\n' "$compact" | sed -n 's/.*"'"$feature"'":\[\([^]]*\)\].*/\1/p' |
                tr ',' '\n' | sed -n 's/^[[:space:]]*"\([^"]*\)"[[:space:]]*$/\1/p' | tr '\n' ' ')
            missing=${missing% }
        else
            missing=$(missing_packages $(feature_packages "$feature"))
        fi
        if [ -n "$missing" ]; then
            echo "EasyWRT: Unavailable $(feature_label "$feature"): missing $missing"
            unavailable=1
        fi
    done
    for feature in adguard adguard_signin; do
        missing=$(missing_packages $(feature_packages "$feature"))
        if [ -n "$missing" ]; then
            echo "EasyWRT: Unavailable $(feature_label "$feature"): missing $missing"
            unavailable=1
        fi
    done
    if [ "$unavailable" = 1 ]; then
        echo 'EasyWRT: Recovery: install the missing packages with the OpenWrt package manager (Settings > Management > Feature dependencies), or re-run with EASYWRT_FULL=1 for optional monitoring packages.'
    else
        echo 'EasyWRT: All optional feature dependencies are installed.'
    fi
}

ensure_core_deps() {
    missing=$(missing_packages $core_packages)
    [ -n "$missing" ] || return 0
    echo "EasyWRT: Installing missing core runtime packages: $missing"
    if [ "$feeds_refreshed" != 1 ]; then
        if "$pm" update; then
            feeds_refreshed=1
        else
            echo "EasyWRT: Could not refresh $pm feeds. Continuing without missing runtime packages: $missing" >&2
            return 0
        fi
    fi
    changed_module=0
    for pkg in $missing; do
        if [ "$pm" = apk ]; then
            apk add "$pkg" || { echo "EasyWRT: Core runtime package unavailable: $pkg" >&2; continue; }
        else
            opkg install "$pkg" || { echo "EasyWRT: Core runtime package unavailable: $pkg" >&2; continue; }
        fi
        case "$pkg" in ucode-mod-*) changed_module=1 ;; esac
    done
    if [ "$changed_module" = 1 ]; then
        rm -f /tmp/luci-indexcache* /tmp/luci-modulecache/* 2>/dev/null || :
        if [ -x /etc/init.d/rpcd ] && /etc/init.d/rpcd reload; then
            echo 'EasyWRT: Reloaded rpcd. Refresh the router web interface.'
        else
            echo 'EasyWRT: Could not reload rpcd. Run /etc/init.d/rpcd reload or restart the router, then refresh.'
        fi
    fi
}

bootstrap_files() {
    for asset in /usr/share/ucode/luci/template/themes/bootstrap/header.ut \
        /usr/share/ucode/luci/template/themes/bootstrap/footer.ut \
        /www/luci-static/bootstrap/cascade.css /www/luci-static/resources/menu-bootstrap.js; do
        [ -s "$asset" ] || return 1
    done
}

ensure_bootstrap() {
    pkg=luci-theme-bootstrap
    if ! installed "$pkg" || ! bootstrap_files; then
        echo "EasyWRT: Installing or repairing Bootstrap through $pm..."
        "$pm" update || fail "Could not refresh $pm feeds. Check network, clock and feed settings."
        feeds_refreshed=1
        if installed "$pkg"; then
            if [ "$pm" = apk ]; then apk fix --reinstall "$pkg"; else opkg --force-reinstall install "$pkg"; fi
        else
            if [ "$pm" = apk ]; then apk add "$pkg"; else opkg install "$pkg"; fi
        fi || fail "Could not install $pkg from the configured feeds."
    fi
    installed "$pkg" && bootstrap_files || fail 'Bootstrap is incomplete. Modern ucode LuCI is required.'
    if [ "$(uci -q get luci.themes.Bootstrap)" != /luci-static/bootstrap ]; then
        uci -q get luci.themes >/dev/null || uci set luci.themes=internal
        uci set luci.themes.Bootstrap=/luci-static/bootstrap
        uci commit luci
    fi
}

# Only on explicit request. Keep the router's own feeds and signature checks.
extras() {
    [ "${EASYWRT_FULL:-0}" = 1 ] || return 0
    for group in 'ucode-mod-uloop ucode-mod-socket curl ca-bundle' \
        'ucode-mod-rtnl ucode-mod-digest' 'ucode-mod-nl80211' \
        'nlbwmon luci-app-nlbwmon' 'rrdtool1 luci-app-statistics collectd-mod-interface collectd-mod-rrdtool'; do
        missing=$(missing_packages $group)
        [ -n "$missing" ] || continue
        if [ "$feeds_refreshed" != 1 ]; then
            if "$pm" update; then
                feeds_refreshed=1
            else
                echo 'EasyWRT: optional feed refresh failed; core installation retained.' >&2
                feature_summary
                return 0
            fi
        fi
        if [ "$pm" = apk ]; then apk add $missing; else opkg install $missing; fi ||
            echo "EasyWRT: optional group unavailable: $missing" >&2
    done
    /usr/libexec/easywrt-services start
    /etc/init.d/rpcd reload
    feature_summary
}

install_easywrt() {
    [ "$(id -u)" = 0 ] || fail 'Run as root over SSH.'
    [ -r /etc/openwrt_release ] || fail 'OpenWrt is required.'
    if command -v apk >/dev/null && apk info -e luci-base >/dev/null 2>&1; then
        pm=apk
    elif command -v opkg >/dev/null; then
        pm=opkg
    else
        fail 'Requires OpenWrt with APK or OPKG and luci-base.'
    fi
    for cmd in uci ucode ubus jsonfilter wget mktemp sha256sum; do
        command -v "$cmd" >/dev/null || fail "Missing $cmd. Requires modern LuCI."
    done
    fs=$(ubus call system board | jsonfilter -e '@.rootfs_type') || fail 'Cannot identify root filesystem.'
    case "$fs" in
        ''|initramfs|tmpfs|ramfs|rootfs) fail 'Persistent storage required. Do not install in recovery mode.' ;;
    esac
    if grep -q ' /overlay ' /proc/mounts; then
        grep -Eq ' /overlay (ext[234]|f2fs|jffs2|ubifs|btrfs|xfs|bcachefs) rw[, ]' /proc/mounts || fail 'No writable persistent overlay.'
    else
        grep -Eq ' / (ext[234]|f2fs|jffs2|ubifs|btrfs|xfs|bcachefs) rw[, ]' /proc/mounts || fail 'No writable persistent root filesystem.'
    fi
    for dep in luci-base luci-mod-status luci-app-package-manager rpcd-mod-ucode uhttpd-mod-ubus usign; do
        installed "$dep" || fail "Missing OpenWrt package: $dep"
    done
    for path in /www/luci-static/resources/luci.js /www/luci-static/resources/view/package-manager.js \
        /usr/libexec/package-manager-call /usr/share/ucode/luci/template/header.ut; do
        [ -s "$path" ] || fail "Incompatible LuCI installation: missing $path"
    done
    [ -z "$(uci changes luci)" ] || fail 'Apply or revert pending LuCI settings first.'
    for conflict in luci-app-cortex luci-theme-cortex cortex-common cortex-clientid cortex-speedtest cortex-latency cortex-chanai; do
        if installed "$conflict"; then fail "Existing $conflict installation; refusing to replace its files."; fi
    done
    ensure_bootstrap
    if installed luci-theme-easywrt; then
        if [ "$pm" = apk ]; then
            old=false
            for release in 1.0.0-r1 1.0.0-r2 1.0.0-r3 1.1.0-r1 1.1.0-r2 1.1.0-r3 1.1.0-r4 1.1.0-r5 \
                1.1.0-r6 1.1.0-r7 1.1.0-r8 1.1.0-r9 1.1.0-r10 1.1.0-r11 1.1.0-r12 1.1.0-r13 1.1.0-r14 1.1.0-r15 1.1.0-r16 1.1.0-r17 1.1.0-r18; do
                if installed "luci-theme-easywrt=$release"; then old=true; fi
            done
        else
            old=false
            if opkg status luci-theme-easywrt | grep -Eq '^Version: (1\.0\.0-r[123]|1\.1\.0-r([1-9]|1[0-8]))$'; then old=true; fi
        fi
        if [ "$old" = false ]; then
            if [ "${EASYWRT_FULL:-0}" = 1 ] && [ -x /usr/libexec/easywrt-services ]; then
                extras
                return 0
            fi
            echo 'EasyWRT is already installed. No changes made.'
            return 0
        fi
    fi
    if [ "$pm" = apk ]; then
        file=luci-theme-easywrt-$version.apk
        digest=51f5fd593049ec4c809e165504304ea38616fa220d449ab13aae772c32ac0f4f
        remove='apk del'
    else
        file=luci-theme-easywrt_${version}_all.ipk
        digest=63f0a3d992ffffd144ff2de934b25cd4a3a31eca719328bcd6537f33c0e36a9d
        remove='opkg remove'
    fi
    dir=$(mktemp -d /tmp/easywrt.XXXXXX) || fail 'Cannot create temporary directory.'
    trap 'rm -rf "$dir"' EXIT
    if ! wget -T 25 -O "$dir/$file" "https://raw.githubusercontent.com/wpfyorg/EasyWRT/v$version/packages/$file"; then
        echo 'EasyWRT: Mirror unavailable, trying GitHub Releases...'
        rm -f "$dir/$file"
        wget -T 25 -O "$dir/$file" "https://github.com/wpfyorg/EasyWRT/releases/download/v$version/$file" || fail 'Both downloads failed. Use the manual installation instructions.'
    fi
    sum=$(sha256sum "$dir/$file")
    [ "${sum%% *}" = "$digest" ] || fail 'Checksum mismatch. Installation stopped.'
    ensure_core_deps
    if [ "$pm" = apk ]; then
        apk --no-network add --allow-untrusted "$dir/$file"
    else
        opkg install "$dir/$file"
    fi || fail "Installation failed. Check $pm output before retrying."
    [ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ] || fail "Theme not activated. Restore with: $remove luci-theme-easywrt"
    extras
    if [ "${EASYWRT_FULL:-0}" != 1 ]; then feature_summary; fi
    echo 'EasyWRT installed. Sign out and reload the router web interface.'
    echo 'See Settings > Management for optional feature dependencies.'
    echo "Rollback: $remove luci-theme-easywrt"
}

install_easywrt
