#!/bin/bash
# Build throwaway local r20/r21 packages for runtime/update-smoke.sh.
# r21 deliberately selects the Bootstrap theme so the health check fails.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
out=$root/.work/update-fixture
mkdir -p "$out"
if [ -f "$out/luci-theme-easywrt-1.1.0-r20.apk" ] && [ -f "$out/luci-theme-easywrt_1.1.0-r20_all.ipk" ] &&
   [ -f "$out/luci-theme-easywrt-1.1.0-r21.apk" ] && [ -f "$out/luci-theme-easywrt_1.1.0-r21_all.ipk" ]; then
    exit 0
fi
restore() {
    if [ -n "${saved:-}" ] && [ -f "$saved" ]; then
        cp "$saved" overlay/etc/uci-defaults/99-easywrt
        python3 build.py >/dev/null
    fi
    [ -z "${saved:-}" ] || rm -f "$saved"
}
trap restore EXIT
python3 build.py >/dev/null
VERSION=1.1.0-r20 python3 packaging/build-ipk.py >/dev/null
VERSION=1.1.0-r20 ./packaging/build-apk.sh >/dev/null
mv dist/luci-theme-easywrt-1.1.0-r20.apk dist/luci-theme-easywrt_1.1.0-r20_all.ipk "$out/"
saved=$(mktemp)
cp overlay/etc/uci-defaults/99-easywrt "$saved"
printf "\nuci set luci.main.mediaurlbase='/luci-static/bootstrap' && uci commit luci\n" >> overlay/etc/uci-defaults/99-easywrt
python3 build.py >/dev/null
VERSION=1.1.0-r21 python3 packaging/build-ipk.py >/dev/null
VERSION=1.1.0-r21 ./packaging/build-apk.sh >/dev/null
mv dist/luci-theme-easywrt-1.1.0-r21.apk dist/luci-theme-easywrt_1.1.0-r21_all.ipk "$out/"
restore
trap - EXIT
