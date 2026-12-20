#!/bin/sh
# Only inside the disposable offline ARM64 test VM. Keep stock package signing keys.
set -e
for f in core base packages luci kmods; do
    echo "/local-feed/$f/packages.adb"
done >/tmp/offline.repositories
apk --no-network --repositories-file /tmp/offline.repositories add ucode-mod-socket ucode-mod-uloop ucode-mod-rtnl ucode-mod-digest ucode-mod-nl80211 ucode-mod-log curl luci-app-nlbwmon nlbwmon rrdtool1
