#!/bin/bash
# Apple Silicon; no NIC, disks, host shares or persistent VM state.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
mkdir -p .work/runtime
cd .work/runtime
base=openwrt-25.12.6-armsr-armv8
fetch() {
    local file=$base-$1
    if [ ! -f "$file" ]; then
        curl -fSL "https://downloads.openwrt.org/releases/25.12.6/targets/armsr/armv8/$file" -o "$file.part"
        mv "$file.part" "$file"
    fi
    echo "$2  $file" | shasum -a 256 -c -
}
fetch generic-kernel.bin 2b9ce48df5536e993ee691339057828488e4a31be9c2bb5d3f6120f1135fcbb0
fetch rootfs.cpio.gz 3b2650b0ec84980258a28e45c869d7915d7dc33c2b66d850a01f2b1edc761379
if [[ ! -x boot || ../../runtime/boot.swift -nt boot ]]; then
    echo '<plist version="1.0"><dict><key>com.apple.security.virtualization</key><true/></dict></plist>' > entitlements.plist
    swiftc ../../runtime/boot.swift -o boot
    codesign -s - --entitlements entitlements.plist -f boot
fi
stage=$(mktemp -d "$PWD/stage.XXXXXX")
trap 'rm -rf "$stage"' EXIT
gzip -dc "$base-rootfs.cpio.gz" > ram
(
    cd "$stage"
    if [[ ${1:-} == apk ]]; then
        mkdir etc
        cp "$root"/dist/luci-theme-easywrt-*.apk easywrt.apk
        cp "$root/verification/apk-guest.sh" etc/rc.local
        if [[ -n ${TEST_FEED:-} ]]; then
            mkdir feed
            cp "$TEST_FEED"/{packages.adb,luci-i18n-base-fr-*.apk} feed/
        fi
        find . | cpio -o -H newc
    else
        tar xf "$root/dist/easywrt-files.tar.gz"
        cp "$root/runtime/guest.sh" etc/rc.local
        find etc usr www | cpio -o -H newc
    fi
) >> ram
./boot "$base-generic-kernel.bin" ram | tee console.log
