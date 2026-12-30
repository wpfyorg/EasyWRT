#!/bin/bash
# Offline isolated OpenWrt guest rehearsal for opt-in image first boot.
# Usage: runtime/image-smoke.sh [release]   (default 25.12.6)
# Uses only cached VM images under .work/runtime; never downloads anything.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
release=${1:-25.12.6}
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
work=$(mktemp -d "${TMPDIR:-/tmp}/easywrt-image.XXXXXX")
trap 'rm -rf "$work"' EXIT
gzip -dc "$rootfs" > "$work/ram"
mkdir "$work/stage"
cp -R "$root/overlay/." "$work/stage/"
# The initramfs guest has no read-only /rom mount.
mkdir -p "$work/stage/rom/etc/config"
cp "$work/stage/etc/config/"cortex-* "$work/stage/rom/etc/config/"
/bin/sh "$root/packaging/pilot/image-stage.sh" "$work/stage"
mkdir -p "$work/stage/etc"
cp "$root/runtime/image-guest.sh" "$work/stage/etc/rc.local"
chmod 755 "$work/stage/etc/rc.local"
(
    cd "$work/stage"
    find . | cpio -o -H newc -R 0:0
) >> "$work/ram"
"$boot" "$kernel" "$work/ram" | tee "$work/console.log"
