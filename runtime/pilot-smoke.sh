#!/bin/bash
# Offline isolated OpenWrt guest lifecycle test for staged split pilot packages.
# Usage: runtime/pilot-smoke.sh apk|opkg <r19-artifact-dir> <r20-artifact-dir>
# Uses only cached VM images under .work/runtime; never downloads anything.
set -euo pipefail
caller=$PWD
root=$(cd "$(dirname "$0")/.." && pwd)
pm=${1:-}
r19=${2:-}
r20=${3:-}
if [ -z "$pm" ] || [ -z "$r19" ] || [ -z "$r20" ]; then
    echo "usage: $0 apk|opkg <r19-artifact-dir> <r20-artifact-dir>" >&2
    exit 2
fi
case "$pm" in
    apk) release=25.12.6 ;;
    opkg) release=24.10.5 ;;
    *) echo "usage: $0 apk|opkg <r19-artifact-dir> <r20-artifact-dir>" >&2; exit 2 ;;
esac
resolve_dir() {
    case "$1" in
        /*) (cd "$1" && pwd) ;;
        *) (cd "$caller/$1" && pwd) ;;
    esac
}
r19=$(resolve_dir "$r19")
r20=$(resolve_dir "$r20")
base=openwrt-$release-armsr-armv8
kernel=$root/.work/runtime/$base-generic-kernel.bin
rootfs=$root/.work/runtime/$base-rootfs.cpio.gz
boot=$root/.work/runtime/boot
for file in "$kernel" "$rootfs"; do
    if [ ! -e "$file" ]; then
        echo "missing cached $file; run OPENWRT_RELEASE=$release runtime/smoke.sh once to prepare it" >&2
        exit 1
    fi
done
bash "$root/runtime/build-boot.sh"
work=$(mktemp -d "${TMPDIR:-/tmp}/easywrt-pilot.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir "$work/stage"
gzip -dc "$rootfs" > "$work/ram"
(
    cd "$work/stage"
    mkdir etc
    cp "$root/runtime/pilot-guest.sh" etc/rc.local
    chmod 755 etc/rc.local
    cp "$root/packaging/pilot/stage-install.sh" stage-install.sh
    chmod 755 stage-install.sh
    # Optional matching release/architecture module for the minimal offline rootfs.
    socket="$root/.work/runtime/$base-ucode/socket.so"
    if [ -f "$socket" ]; then
        test -s "$socket"
        mkdir -p usr/lib/ucode
        cp "$socket" usr/lib/ucode/socket.so
    fi
    mkdir r19 r20
    packages="core:luci-theme-easywrt wifi:easywrt-wifi multiap:easywrt-multiap speedtest:easywrt-addon-speedtest adguard:easywrt-addon-adguard usteer:easywrt-addon-usteer catalog:easywrt-pilot-catalog traffic:easywrt-addon-traffic latency:easywrt-addon-latency clientid:easywrt-addon-clientid chanai:easywrt-addon-chanai dns-activity:easywrt-addon-dns-activity history:easywrt-addon-history analytics:easywrt-addon-analytics cloud:easywrt-addon-cloud storage:easywrt-addon-storage sqm:easywrt-addon-sqm parental:easywrt-addon-parental"
    for spec in $packages; do
        short=${spec%%:*}
        pkg=${spec#*:}
        if [ "$pm" = apk ]; then
            cp "$r19/$pkg-1.1.0-r19.apk" "r19-$short.apk"
            cp "$r20/$pkg-1.1.0-r20.apk" "r20-$short.apk"
            cp "$r19/$pkg-1.1.0-r19.apk" "r19/"
            cp "$r20/$pkg-1.1.0-r20.apk" "r20/"
        else
            cp "$r19/${pkg}_1.1.0-r19_all.ipk" "r19-$short.ipk"
            cp "$r20/${pkg}_1.1.0-r20_all.ipk" "r20-$short.ipk"
            cp "$r19/${pkg}_1.1.0-r19_all.ipk" "r19/"
            cp "$r20/${pkg}_1.1.0-r20_all.ipk" "r20/"
        fi
    done
    find . | cpio -o -H newc -R 0:0
) >> "$work/ram"
set +e
"$boot" "$kernel" "$work/ram" | tee "$work/console.log"
boot_status=$?
set -e
if [ "$boot_status" -ne 0 ]; then
    echo "pilot smoke failed: guest boot exited $boot_status" >&2
    exit 1
fi
if grep -q 'EASYWRT_FAIL' "$work/console.log"; then
    echo "pilot smoke failed: guest reported EASYWRT_FAIL" >&2
    exit 1
fi
if ! grep -qw 'EASYWRT_PASS' "$work/console.log" ||
   ! grep -qw 'EASYWRT_PILOT_PASS' "$work/console.log"; then
    echo "pilot smoke failed: missing EASYWRT_PASS EASYWRT_PILOT_PASS" >&2
    exit 1
fi
