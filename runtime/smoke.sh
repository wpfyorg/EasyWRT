#!/bin/bash
# Apple Silicon; no NIC, disks, host shares or persistent VM state.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
mkdir -p .work/runtime
cd .work/runtime
release=${OPENWRT_RELEASE:-25.12.7}
base=openwrt-$release-armsr-armv8
fetch() {
    local file=$base-$1
    if [ ! -f "$file" ]; then
        curl -fSL "https://downloads.openwrt.org/releases/$release/targets/armsr/armv8/$file" -o "$file.part"
        mv "$file.part" "$file"
    fi
    echo "$2  $file" | shasum -a 256 -c -
}
case "$release" in
    24.10.5)
        fetch generic-kernel.bin c3c7276e8cf3108168323523cc58a0c9656e72f59e0014f440be0ab739efc90b
        fetch rootfs.cpio.gz ca7f273ba6109351bc02dabdc19fafd0d30f701517226c92c667b964c17f7034 ;;
    25.12.6)
        fetch generic-kernel.bin 2b9ce48df5536e993ee691339057828488e4a31be9c2bb5d3f6120f1135fcbb0
        fetch rootfs.cpio.gz 3b2650b0ec84980258a28e45c869d7915d7dc33c2b66d850a01f2b1edc761379 ;;
    25.12.7)
        fetch generic-kernel.bin 10380bc7e628ab16c5a946894b42739d8ed00eebdb41b963776e14e689ece711
        fetch rootfs.cpio.gz e646d4c1bc6f290303e7db311187498daf458179ed446e897e6cc4604d2a682c ;;
    *) exit 1 ;;
esac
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
    if [[ -n ${EASYWRT_FEED:-} ]]; then
        cp -R "$EASYWRT_FEED" local-feed
        cp "$root/verification/load-feed.sh" load-feed.sh
    fi
    if [[ ${1:-} == apk || ${1:-} == opkg ]]; then
        mkdir etc
        version=${VERSION:-$(sh "$root/install.sh" --version)}
        if [[ $1 == opkg ]]; then
            cp "$root/dist/luci-theme-easywrt_${version}_all.ipk" easywrt.ipk
        else
            cp "$root/dist/luci-theme-easywrt-$version.apk" easywrt.apk
        fi
        cp "$root/verification/apk-guest.sh" etc/rc.local
        cp "$root/install.sh" install.sh
        if [[ $1 == apk && -f "$root/dist/luci-theme-easywrt-1.0.0-r3.apk" ]]; then
            cp "$root/dist/luci-theme-easywrt-1.0.0-r3.apk" previous.apk
        elif [[ $1 == opkg && -f "$root/dist/luci-theme-easywrt_1.0.0-r3_all.ipk" ]]; then
            cp "$root/dist/luci-theme-easywrt_1.0.0-r3_all.ipk" previous.ipk
        fi
        if [[ -n ${TEST_FEED:-} ]]; then
            mkdir feed
            cp "$TEST_FEED"/{packages.adb,luci-i18n-base-fr-*.apk} feed/
        fi
        find . | cpio -o -H newc
    else
        tar xf "$root/dist/easywrt-files.tar.gz"
        cp "$root/runtime/guest.sh" etc/rc.local
        echo "$release" > etc/expected-release
        find . | cpio -o -H newc
    fi
) >> ram
./boot "$base-generic-kernel.bin" ram | tee console.log
