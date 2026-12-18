#!/bin/sh
# EasyWRT community build. Run on the router with sh, not by sourcing.
set -eu

fail() { echo "EasyWRT: $*" >&2; exit 1; }

install_easywrt() {
    [ "$(id -u)" = 0 ] || fail 'Run as root over SSH.'
    [ -r /etc/openwrt_release ] && [ -r /tmp/sysinfo/board_name ] || fail 'OpenWrt is required.'
    . /etc/openwrt_release
    [ "$(cat /tmp/sysinfo/board_name)" = 'jiorouter,ax6000-jidu6j01' ] || fail 'Only Jio AX6000 JIDU6J01 is supported.'
    [ "${DISTRIB_RELEASE:-}" = 25.12.6 ] && [ "${DISTRIB_TARGET:-}" = mediatek/filogic ] || fail 'Requires OpenWrt 25.12.6 mediatek/filogic.'
    grep -q ' /overlay ' /proc/mounts || fail 'No persistent overlay found. Do not install in recovery mode.'
    for cmd in apk uci wget mktemp sha256sum; do
        command -v "$cmd" >/dev/null || fail "Missing $cmd."
    done
    if apk info -e luci-theme-easywrt >/dev/null 2>&1; then
        echo 'EasyWRT is already installed. No changes made.'
        return 0
    fi
    [ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/bootstrap ] || fail 'Select the Bootstrap theme before installing.'
    [ -z "$(uci changes luci)" ] || fail 'Apply or revert pending LuCI settings first.'
    for dep in luci-base luci-mod-status luci-theme-bootstrap luci-app-package-manager; do
        apk info -e "$dep" >/dev/null 2>&1 || fail "Missing OpenWrt package: $dep"
    done
    dir=$(mktemp -d /tmp/easywrt.XXXXXX) || fail 'Cannot create temporary directory.'
    trap 'rm -rf "$dir"' EXIT
    file=luci-theme-easywrt-1.0.0-r1.apk
    digest=aec326c4297810ee3dd8f49c2c2c421332df0420da701411c91bb1bf11882a29
    wget -O "$dir/$file" "https://github.com/wpfyorg/EasyWRT/releases/download/v1.0.0-r1/$file" || fail 'Download failed.'
    sum=$(sha256sum "$dir/$file")
    [ "${sum%% *}" = "$digest" ] || fail 'Checksum mismatch. Installation stopped.'
    apk --no-network add --allow-untrusted "$dir/$file" || fail 'APK installation failed. Check apk info -e luci-theme-easywrt before retrying.'
    [ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ] || fail 'Theme not activated. Restore with: apk del luci-theme-easywrt'
    echo 'EasyWRT installed. Sign out and reload the router web interface.'
    echo 'Rollback: apk del luci-theme-easywrt'
}

install_easywrt
