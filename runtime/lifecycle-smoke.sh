#!/bin/bash
# Offline isolated OpenWrt guest integration lifecycle test for split pilot add-ons.
# Usage: runtime/lifecycle-smoke.sh apk|opkg
# Builds artifacts from a fresh snapshot of the current working tree, then boots
# one disposable cached-image guest at a time with no network or persistent disk.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
pm=${1:-}
case "$pm" in
    apk) release=25.12.6 ;;
    opkg) release=24.10.5 ;;
    *) echo "usage: $0 apk|opkg" >&2; exit 2 ;;
esac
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

apk=${APK:-}
if [ -z "$apk" ] && [ -x /tmp/easywrt-d-apk/build/src/apk ]; then
    apk=/tmp/easywrt-d-apk/build/src/apk
fi
if [ -z "$apk" ] && command -v apk >/dev/null 2>&1; then
    apk=$(command -v apk)
fi
if [ "$pm" = apk ] && { [ -z "$apk" ] || [ ! -x "$apk" ]; }; then
    echo "missing local apk tool; set APK=/path/to/apk-tools-3" >&2
    exit 1
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/easywrt-lifecycle.XXXXXX")
trap 'rm -rf "$work"' EXIT
snapshot=$work/snapshot
mkdir -p "$snapshot"
cp -R "$root/overlay" "$root/packaging" "$root/install.sh" "$snapshot/"
out=$work/artifacts
if [ "$pm" = apk ]; then
    if ! APK="$apk" python3 "$snapshot/packaging/build-pilot.py" --output "$out" >"$work/build.log" 2>&1; then
        cat "$work/build.log" >&2
        exit 1
    fi
else
    if ! env -u APK python3 "$snapshot/packaging/build-pilot.py" --output "$out" >"$work/build.log" 2>&1; then
        cat "$work/build.log" >&2
        exit 1
    fi
fi
version=$(sh "$snapshot/install.sh" --version)
echo "lifecycle-smoke: package manager=$pm guest=$release version=$version work=$work"

stage=$work/stage
mkdir -p "$stage/etc" "$stage/artifacts"
cp "$root/runtime/lifecycle-guest.sh" "$stage/etc/rc.local"
chmod 755 "$stage/etc/rc.local"
printf '%s\n' "$pm" > "$stage/lifecycle-pm"
printf '%s\n' "$version" > "$stage/lifecycle-version"

case "$pm" in
    apk)
        for pkg in luci-theme-easywrt easywrt-wifi easywrt-multiap \
                   easywrt-addon-speedtest easywrt-addon-adguard \
                   easywrt-addon-usteer easywrt-pilot-catalog; do
            cp "$out/$pkg-$version.apk" "$stage/artifacts/"
        done
        ;;
    opkg)
        for pkg in luci-theme-easywrt easywrt-wifi easywrt-multiap \
                   easywrt-addon-speedtest easywrt-addon-adguard \
                   easywrt-addon-usteer easywrt-pilot-catalog; do
            cp "$out/${pkg}_${version}_all.ipk" "$stage/artifacts/"
        done
        ;;
esac

gzip -dc "$rootfs" > "$work/ram"
(cd "$stage" && find . | cpio -o -H newc 2>/dev/null) >> "$work/ram"
set +e
"$boot" "$kernel" "$work/ram" | tee "$work/console.log"
rc=${PIPESTATUS[0]}
set -e
summary=$(grep '^LIFECYCLE_SUMMARY ' "$work/console.log" | tail -1 || true)
if [ "$rc" -ne 0 ] || grep -q 'EASYWRT_FAIL' "$work/console.log" ||
   ! grep -q 'EASYWRT_PASS EASYWRT_LIFECYCLE_PASS' "$work/console.log" ||
   [ -z "$summary" ]; then
    echo "lifecycle-smoke: guest failed for $pm (boot exit $rc); last console lines:" >&2
    tail -80 "$work/console.log" >&2 || true
    [ "$rc" -ne 0 ] && exit "$rc"
    exit 1
fi
echo "lifecycle-smoke: $summary"
