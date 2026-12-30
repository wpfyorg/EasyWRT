#!/bin/bash
# Build throwaway local r20/r21 packages for runtime/update-smoke.sh.
# r21 deliberately selects the Bootstrap theme so the health check fails.
# With "split", also build isolated r19/r20/r21 split-pilot package sets.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
out=$root/.work/update-fixture
mkdir -p "$out"
want_split=${1:-}
core_ready=0
if [ -f "$out/luci-theme-easywrt-1.1.0-r20.apk" ] && [ -f "$out/luci-theme-easywrt_1.1.0-r20_all.ipk" ] &&
   [ -f "$out/luci-theme-easywrt-1.1.0-r21.apk" ] && [ -f "$out/luci-theme-easywrt_1.1.0-r21_all.ipk" ]; then
    core_ready=1
fi
apk_tool=${APK:-}
if [ -z "$apk_tool" ] && [ -x /tmp/easywrt-d-apk/build/src/apk ]; then
    apk_tool=/tmp/easywrt-d-apk/build/src/apk
fi
if [ -z "$apk_tool" ] && command -v apk >/dev/null 2>&1; then
    apk_tool=$(command -v apk)
fi
need_apk=0
if [ -n "$apk_tool" ] && [ -x "$apk_tool" ]; then
    [[ "$apk_tool" = /* ]] || apk_tool="$root/$apk_tool"
    need_apk=1
fi
split_packages="luci-theme-easywrt easywrt-wifi easywrt-multiap easywrt-addon-speedtest easywrt-addon-adguard easywrt-addon-usteer easywrt-addon-traffic easywrt-addon-latency easywrt-addon-clientid easywrt-addon-chanai easywrt-addon-dns-activity easywrt-addon-history easywrt-addon-analytics easywrt-addon-cloud easywrt-addon-storage easywrt-addon-sqm easywrt-addon-parental easywrt-pilot-catalog"
split_target_ready() {
    dir=$1
    ver=$2
    for pkg in $split_packages; do
        [ -f "$dir/${pkg}_${ver}_all.ipk" ] || return 1
        if [ "$need_apk" = 1 ]; then
            [ -f "$dir/${pkg}-${ver}.apk" ] || return 1
        fi
    done
    return 0
}
split_ready=0
if [ "$want_split" = split ] &&
   split_target_ready "$out/split-r19" 1.1.0-r19 &&
   split_target_ready "$out/split-r20" 1.1.0-r20 &&
   split_target_ready "$out/split-r21" 1.1.0-r21; then
    split_ready=1
fi
if [ "$core_ready" = 1 ] && { [ "$want_split" != split ] || [ "$split_ready" = 1 ]; }; then
    exit 0
fi

if [ "$core_ready" != 1 ]; then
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
fi

if [ "$want_split" = split ] && [ "$split_ready" != 1 ]; then
build_split() {
    n=$1
    ver=1.1.0-r$n
    target=$out/split-r$n
    if split_target_ready "$target" "$ver"; then
        return 0
    fi
    tmp=$(mktemp -d)
    mkdir -p "$tmp/packaging"
    cp -R "$root/overlay" "$tmp/overlay"
    cp -R "$root/packaging/pilot" "$tmp/packaging/pilot"
    cp "$root/packaging/build-pilot.py" "$root/packaging/deactivate.sh" \
        "$root/packaging/removed.sh" "$tmp/packaging/"
    cp "$root/install.sh" "$tmp/install.sh"
    python3 - "$tmp/install.sh" "$ver" <<'PY'
import re, sys
from pathlib import Path
p = Path(sys.argv[1])
p.write_text(re.sub(r'^version=.*$', 'version=' + sys.argv[2], p.read_text(), count=1, flags=re.M))
PY
    if [ "$n" = 21 ]; then
        printf "\nuci set luci.main.mediaurlbase='/luci-static/bootstrap' && uci commit luci\n" \
            >> "$tmp/overlay/etc/uci-defaults/99-easywrt"
    fi
    rm -rf "$target"
    if [ "$need_apk" = 1 ]; then
        (cd "$tmp" && APK="$apk_tool" python3 packaging/build-pilot.py --output "$target" >/dev/null)
    else
        (cd "$tmp" && env -u APK python3 packaging/build-pilot.py --output "$target" >/dev/null)
    fi
    rm -rf "$tmp"
}
trap 'rm -rf "${tmp:-}"' EXIT
build_split 19
build_split 20
build_split 21
trap - EXIT
fi
