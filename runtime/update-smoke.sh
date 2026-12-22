#!/bin/bash
# Isolated OpenWrt VM for the updater: r18 -> r19 package upgrade and local
# signed r19 -> r20 -> rollback fixtures. Never run on a real router.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
"$root/runtime/update-fixtures.sh"
mkdir -p .work/runtime
cd .work/runtime
pm=${1:-apk}
case "$pm" in
    apk) release=25.12.6 ;;
    opkg) release=24.10.5 ;;
    *) echo "usage: $0 apk|opkg" >&2; exit 2 ;;
esac
base=openwrt-$release-armsr-armv8
fetch() {
    local file=$base-$1
    if [ ! -f "$file" ]; then
        curl -fSL "https://downloads.openwrt.org/releases/$release/targets/armsr/armv8/$file" -o "$file.part"
        mv "$file.part" "$file"
    fi
    echo "$2  $file" | shasum -a 256 -c -
}
if [ "$release" = 24.10.5 ]; then
    fetch generic-kernel.bin c3c7276e8cf3108168323523cc58a0c9656e72f59e0014f440be0ab739efc90b
    fetch rootfs.cpio.gz ca7f273ba6109351bc02dabdc19fafd0d30f701517226c92c667b964c17f7034
else
    fetch generic-kernel.bin 2b9ce48df5536e993ee691339057828488e4a31be9c2bb5d3f6120f1135fcbb0
    fetch rootfs.cpio.gz 3b2650b0ec84980258a28e45c869d7915d7dc33c2b66d850a01f2b1edc761379
fi
if [[ ! -x boot || ../../runtime/boot.swift -nt boot ]]; then
    echo '<plist version="1.0"><dict><key>com.apple.security.virtualization</key><true/></dict></plist>' > entitlements.plist
    swiftc ../../runtime/boot.swift -o boot
    codesign -s - --entitlements entitlements.plist -f boot
fi
stage=$(mktemp -d "$PWD/upd-stage.XXXXXX")
trap 'rm -rf "$stage"' EXIT
gzip -dc "$base-rootfs.cpio.gz" > upd-ram
(
    cd "$stage"
    mkdir -p etc fixture
    cp "$root/packages/update.json" "$root/packages/update.json.sig" fixture/
    cp "$root/verification/update-guest.sh" etc/rc.local
    chmod 755 etc/rc.local
    ext=apk; [ "$pm" = opkg ] && ext=ipk
    if [ "$pm" = apk ]; then
        cp "$root/packages/luci-theme-easywrt-1.1.0-r18.apk" r18.apk
        cp "$root/dist/luci-theme-easywrt-1.1.0-r19.apk" r19.apk
        cp "$root/.work/update-fixture/luci-theme-easywrt-1.1.0-r20.apk" r20.apk
        cp "$root/.work/update-fixture/luci-theme-easywrt-1.1.0-r21.apk" r21.apk
    else
        cp "$root/packages/luci-theme-easywrt_1.1.0-r18_all.ipk" r18.ipk
        cp "$root/dist/luci-theme-easywrt_1.1.0-r19_all.ipk" r19.ipk
        cp "$root/.work/update-fixture/luci-theme-easywrt_1.1.0-r20_all.ipk" r20.ipk
        cp "$root/.work/update-fixture/luci-theme-easywrt_1.1.0-r21_all.ipk" r21.ipk
    fi
    # The fixture metadata carries both package formats for every release.
    cp "$root/dist/luci-theme-easywrt-1.1.0-r19.apk" r19.apk 2>/dev/null || true
    cp "$root/dist/luci-theme-easywrt_1.1.0-r19_all.ipk" r19.ipk 2>/dev/null || true
    cp "$root/.work/update-fixture/luci-theme-easywrt-1.1.0-r20.apk" r20.apk 2>/dev/null || true
    cp "$root/.work/update-fixture/luci-theme-easywrt_1.1.0-r20_all.ipk" r20.ipk 2>/dev/null || true
    cp "$root/.work/update-fixture/luci-theme-easywrt-1.1.0-r21.apk" r21.apk 2>/dev/null || true
    cp "$root/.work/update-fixture/luci-theme-easywrt_1.1.0-r21_all.ipk" r21.ipk 2>/dev/null || true
    find . | cpio -o -H newc
) >> upd-ram
./boot "$base-generic-kernel.bin" upd-ram | tee console-update.log
