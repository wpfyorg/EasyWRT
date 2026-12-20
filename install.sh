#!/bin/sh
# Run over SSH on persistent OpenWrt. No firmware or board changes.
set -eu

fail() { echo "EasyWRT: $*" >&2; exit 1; }

installed() {
    if [ "$pm" = apk ]; then
        apk info -e "$1" >/dev/null 2>&1
    else
        opkg status "$1" | grep -q '^Status: .* installed$'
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
    for dep in luci-base luci-mod-status luci-app-package-manager; do
        installed "$dep" || fail "Missing OpenWrt package: $dep"
    done
    for path in /www/luci-static/resources/luci.js /www/luci-static/resources/view/package-manager.js \
        /usr/libexec/package-manager-call /usr/share/ucode/luci/template/header.ut; do
        [ -s "$path" ] || fail "Incompatible LuCI installation: missing $path"
    done
    [ -z "$(uci changes luci)" ] || fail 'Apply or revert pending LuCI settings first.'
    ensure_bootstrap
    version=1.0.0-r3
    if installed luci-theme-easywrt; then
        if [ "$pm" != apk ] || ! (apk info -e 'luci-theme-easywrt=1.0.0-r1' >/dev/null 2>&1 || apk info -e 'luci-theme-easywrt=1.0.0-r2' >/dev/null 2>&1); then
            echo 'EasyWRT is already installed. No changes made.'
            return 0
        fi
    fi
    if [ "$pm" = apk ]; then
        file=luci-theme-easywrt-$version.apk
        digest=04a2fe4a57c34388e256178d9627812603744741beb2a785037e2d7ae25257dd
        remove='apk del'
    else
        file=luci-theme-easywrt_${version}_all.ipk
        digest=829359b1ff905e166d26e441ccd1320f44299716fa6eb96a6f4e59b9bd0f3cca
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
    if [ "$pm" = apk ]; then
        apk --no-network add --allow-untrusted "$dir/$file"
    else
        opkg install "$dir/$file"
    fi || fail "Installation failed. Check $pm output before retrying."
    [ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ] || fail "Theme not activated. Restore with: $remove luci-theme-easywrt"
    echo 'EasyWRT installed. Sign out and reload the router web interface.'
    echo "Rollback: $remove luci-theme-easywrt"
}

install_easywrt
