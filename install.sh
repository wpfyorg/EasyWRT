#!/bin/sh
# EasyWRT is a noarch UI package. Check the running system, never guess from a board ID.
set -eu

fail() { echo "EasyWRT: $*" >&2; exit 1; }

install_easywrt() {
    [ "$(id -u)" = 0 ] || fail 'Run as root over SSH.'
    [ -r /etc/openwrt_release ] || fail 'OpenWrt is required.'
    for cmd in apk uci ucode ubus jsonfilter wget mktemp sha256sum; do
        command -v "$cmd" >/dev/null || fail "Missing $cmd. Requires APK-based OpenWrt with modern LuCI."
    done
    # SquashFS uses a writable overlay. Ext4 and other disk images may mount / directly.
    fs=$(ubus call system board | jsonfilter -e '@.rootfs_type') || fail 'Cannot identify root filesystem.'
    case "$fs" in
        ''|initramfs|tmpfs|ramfs|rootfs) fail 'Persistent storage required. Do not install in recovery mode.' ;;
    esac
    if grep -q ' /overlay ' /proc/mounts; then
        grep -Eq ' /overlay (ext[234]|f2fs|jffs2|ubifs|btrfs|xfs|bcachefs) rw[, ]' /proc/mounts || fail 'No writable persistent overlay.'
    else
        grep -Eq ' / (ext[234]|f2fs|jffs2|ubifs|btrfs|xfs|bcachefs) rw[, ]' /proc/mounts || fail 'No writable persistent root filesystem.'
    fi
    for dep in luci-base luci-mod-status luci-theme-bootstrap luci-app-package-manager; do
        apk info -e "$dep" >/dev/null 2>&1 || fail "Missing OpenWrt package: $dep"
    done
    for path in /usr/share/ucode/luci/template/themes/bootstrap/header.ut \
        /usr/share/ucode/luci/template/themes/bootstrap/footer.ut \
        /www/luci-static/bootstrap/cascade.css /www/luci-static/resources/menu-bootstrap.js \
        /www/luci-static/resources/luci.js /www/luci-static/resources/view/package-manager.js \
        /usr/libexec/package-manager-call; do
        [ -s "$path" ] || fail "Incompatible LuCI installation: missing $path"
    done
    [ "$(uci -q get luci.themes.Bootstrap)" = /luci-static/bootstrap ] || fail 'Bootstrap recovery theme is not registered.'
    [ -z "$(uci changes luci)" ] || fail 'Apply or revert pending LuCI settings first.'
    version=1.0.0-r2
    digest=161b03d9ad96e3cccad4735a9044815b54bfe0f4f717b02cc9c9b306a90b367f
    if apk info -e luci-theme-easywrt >/dev/null 2>&1; then
        if ! apk info -e 'luci-theme-easywrt=1.0.0-r1' >/dev/null 2>&1; then
            echo 'EasyWRT is already installed. No changes made.'
            return 0
        fi
        [ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ] || fail 'Existing EasyWRT is inactive. Remove it before reinstalling.'
    else
        [ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/bootstrap ] || fail 'Select the Bootstrap theme before installing.'
    fi
    dir=$(mktemp -d /tmp/easywrt.XXXXXX) || fail 'Cannot create temporary directory.'
    trap 'rm -rf "$dir"' EXIT
    file=luci-theme-easywrt-$version.apk
    wget -O "$dir/$file" "https://github.com/wpfyorg/EasyWRT/releases/download/v$version/$file" || fail 'Download failed.'
    sum=$(sha256sum "$dir/$file")
    [ "${sum%% *}" = "$digest" ] || fail 'Checksum mismatch. Installation stopped.'
    apk --no-network add --allow-untrusted "$dir/$file" || fail 'APK installation failed. Check apk info -e luci-theme-easywrt before retrying.'
    [ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ] || fail 'Theme not activated. Restore with: apk del luci-theme-easywrt'
    echo 'EasyWRT installed. Sign out and reload the router web interface.'
    echo 'Rollback: apk del luci-theme-easywrt'
}

install_easywrt
