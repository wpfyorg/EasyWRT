#!/bin/bash
# Offline isolated OpenWrt guest migration rehearsal:
# published bundled r19 -> staged split r20 -> rollback to bundled r19,
# plus published bundled r1/r6/r15-r18 paths and the unsupported r3 refusal.
# Usage: runtime/migration-smoke.sh apk|opkg
# Uses only cached VM images under .work/runtime; never downloads anything.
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
if [ "$pm" = apk ]; then
    apk_tool=${APK:-/tmp/easywrt-d-apk/build/src/apk}
    if [ ! -x "$apk_tool" ]; then
        echo "missing executable apk-tools 3 tool: $apk_tool" >&2
        exit 1
    fi
    r19_file=luci-theme-easywrt-1.1.0-r19.apk
    ext=apk
else
    r19_file=luci-theme-easywrt_1.1.0-r19_all.ipk
    ext=ipk
fi
expected=$(awk -v f="$r19_file" '$2 == f { print $1 }' "$root/packages/SHA256SUMS")
[ -n "$expected" ] || { echo "missing SHA256SUMS entry for $r19_file" >&2; exit 1; }
actual=$(shasum -a 256 "$root/packages/$r19_file" | awk '{ print $1 }')
if [ "$actual" != "$expected" ]; then
    echo "SHA256 mismatch for packages/$r19_file: expected $expected got $actual" >&2
    exit 1
fi
echo "verified packages/$r19_file sha256 $actual"

# Published packages/SHA256SUMS and update.json only cover r18/r19. The older
# local artifacts have no published checksum file, so pin their digests here
# to catch accidental substitution during offline rehearsals.
older_sha() {
    awk -v f="$1" '$2 == f { print $1 }' <<'EOF'
04a2fe4a57c34388e256178d9627812603744741beb2a785037e2d7ae25257dd  luci-theme-easywrt-1.0.0-r3.apk
829359b1ff905e166d26e441ccd1320f44299716fa6eb96a6f4e59b9bd0f3cca  luci-theme-easywrt_1.0.0-r3_all.ipk
0ba788310e02c9daa4555a0488248f065a7eb7dfb3738f72e072a27e792c935d  luci-theme-easywrt-1.1.0-r1.apk
2b35ecdfccd51a327948aa304009a94c087f848dc05dcfde0964a14142ace957  luci-theme-easywrt_1.1.0-r1_all.ipk
e52d5e8bde324ef3fccd0d5a2e1a7a4f256a8c22187826cdf414322194cda954  luci-theme-easywrt-1.1.0-r6.apk
968216fc22c2931cc2a08708939007b0c109e00d33eba41c5f797ea78f8d15b3  luci-theme-easywrt_1.1.0-r6_all.ipk
893d910aa7fe9526156dda4b7ef4efca2e80b94da6983a3403bc66c2b338464d  luci-theme-easywrt-1.1.0-r15.apk
60930c23bfcf5e7fec29a5aca9f4c95bb35b62ad18a4a57d3470173a85e45e58  luci-theme-easywrt_1.1.0-r15_all.ipk
0a8673eec440683ab0b51ff2ce7f8c205cedfbc0297fe8f7e5428c37260ddbe4  luci-theme-easywrt-1.1.0-r16.apk
848abcd4bdf7267e6ae8393656854cc78d62352db938f9766a5eef7d81b3b301  luci-theme-easywrt_1.1.0-r16_all.ipk
1b07d987f09e9b56ab75b34f3b5b7c4850f02f9630bf8dbf91415e9812d1d692  luci-theme-easywrt-1.1.0-r17.apk
2041f22d42091eb84bf8235bec68a5b3f798930951faa4f373e63ed85c1afe79  luci-theme-easywrt_1.1.0-r17_all.ipk
6146fee0ba5ba006702e3673a402dad8f34baaf9399c1d765d2e737c773c3593  luci-theme-easywrt-1.1.0-r18.apk
1dd3fbcc6b906c16b9eaf40efc433eb9310093752272b09060367e0503f459f5  luci-theme-easywrt_1.1.0-r18_all.ipk
EOF
}

stage_old() {
    old_rel=$1
    if [ "$pm" = apk ]; then
        old_file=luci-theme-easywrt-1.1.0-r$old_rel.apk
    else
        old_file=luci-theme-easywrt_1.1.0-r${old_rel}_all.ipk
    fi
    if [ ! -f "$root/packages/$old_file" ]; then
        echo "missing local published artifact packages/$old_file" >&2
        exit 1
    fi
    old_sha=$(shasum -a 256 "$root/packages/$old_file" | awk '{ print $1 }')
    old_expected=$(older_sha "$old_file")
    [ -n "$old_expected" ] || { echo "missing rehearsal checksum for $old_file" >&2; exit 1; }
    if [ "$old_sha" != "$old_expected" ]; then
        echo "SHA256 mismatch for packages/$old_file: expected $old_expected got $old_sha" >&2
        exit 1
    fi
    echo "staged packages/$old_file sha256 $old_sha"
}

for old_rel in 1 6 15 16 17 18; do
    stage_old "$old_rel"
done
if [ "$pm" = apk ]; then
    r3_file=luci-theme-easywrt-1.0.0-r3.apk
else
    r3_file=luci-theme-easywrt_1.0.0-r3_all.ipk
fi
[ -f "$root/packages/$r3_file" ] || { echo "missing local published artifact packages/$r3_file" >&2; exit 1; }
r3_sha=$(shasum -a 256 "$root/packages/$r3_file" | awk '{ print $1 }')
r3_expected=$(older_sha "$r3_file")
[ -n "$r3_expected" ] || { echo "missing rehearsal checksum for $r3_file" >&2; exit 1; }
if [ "$r3_sha" != "$r3_expected" ]; then
    echo "SHA256 mismatch for packages/$r3_file: expected $r3_expected got $r3_sha" >&2
    exit 1
fi
echo "staged packages/$r3_file sha256 $r3_sha"

work=$(mktemp -d /tmp/easywrt-migration.XXXXXX)
trap 'rm -rf "$work"' EXIT
echo "workdir: $work"

# Build a long-running guest boot helper from the checked-in source without
# touching .work/runtime/boot or runtime/boot.swift. Long migration rehearsals
# can exceed the cached binary's 120s timeout.
boot_timeout=${MIGRATION_BOOT_TIMEOUT:-600}
if command -v swiftc >/dev/null 2>&1 && command -v codesign >/dev/null 2>&1; then
    sed "s/now() + 120/now() + $boot_timeout/" "$root/runtime/boot.swift" > "$work/boot.swift"
    if ! grep -q "now() + $boot_timeout" "$work/boot.swift"; then
        echo "could not adjust boot timeout in temporary copy of runtime/boot.swift" >&2
        exit 1
    fi
    printf '%s\n' '<plist version="1.0"><dict><key>com.apple.security.virtualization</key><true/></dict></plist>' > "$work/entitlements.plist"
    if swiftc "$work/boot.swift" -o "$work/boot" >"$work/boot-build.log" 2>&1 &&
        codesign -s - --entitlements "$work/entitlements.plist" -f "$work/boot" >>"$work/boot-build.log" 2>&1; then
        boot="$work/boot"
        echo "built long-run guest boot helper with ${boot_timeout}s timeout"
    else
        echo "warning: could not build long-run boot helper; using cached $boot" >&2
        cat "$work/boot-build.log" >&2
    fi
else
    echo "warning: swiftc/codesign unavailable; using cached $boot (timeout may be 120s)" >&2
fi

# Build r20 from a temporary copy of the current working tree (including
# uncommitted pilot files), changing only the copy's install.sh version line.
# The repo's install.sh keeps whatever public version it has (not necessarily
# r19); the staged target below stays the historical r20 fixture.
mkdir -p "$work/src"
rsync -a \
    --exclude .git --exclude .work --exclude dist --exclude packages \
    --exclude screenshots --exclude '*.bin' \
    "$root/" "$work/src/"
python3 - "$work/src/install.sh" 1.1.0-r20 <<'PY'
import re
import sys
from pathlib import Path
path = Path(sys.argv[1])
text, count = re.subn(r'^version=.*$', 'version=' + sys.argv[2], path.read_text(), count=1, flags=re.M)
if count != 1:
    raise SystemExit('install.sh version line not found in temporary copy')
path.write_text(text)
PY
grep -qx 'version=1.1.0-r20' "$work/src/install.sh"
if [ "$pm" = apk ]; then
    APK="$apk_tool" python3 "$work/src/packaging/build-pilot.py" --output "$work/r20" >"$work/build.log" 2>&1
else
    env -u APK python3 "$work/src/packaging/build-pilot.py" --output "$work/r20" >"$work/build.log" 2>&1
fi || {
    cat "$work/build.log"
    exit 1
}
echo "built staged split r20 packages from temporary working-tree copy"

# Synthetic packages with a missing dependency or digest for guard refusal.
if [ "$pm" = apk ]; then
    mkdir -p "$work/baddep/files/usr/share"
    printf 'bad-dependency-guard-test\n' > "$work/baddep/files/usr/share/easywrt-test-bad-dep"
    "$apk_tool" mkpkg --no-xattrs --compression deflate \
        -F "$work/baddep/files" -o "$work/baddep-wifi.apk" \
        -I name:easywrt-wifi -I version:1.1.0-r20 -I arch:noarch \
        -I description:'EasyWRT bad dependency guard test' \
        -I 'depends:luci-theme-easywrt missing-easywrt-test-dep' >/dev/null
    "$apk_tool" verify --allow-untrusted "$work/baddep-wifi.apk" >/dev/null
    mkdir -p "$work/baddigest/files/usr/share"
    printf 'bad-digest-guard-test\n' > "$work/baddigest/files/usr/share/easywrt-test-bad-digest"
    "$apk_tool" mkpkg --no-xattrs --compression deflate \
        -F "$work/baddigest/files" -o "$work/baddigest-speedtest.apk" \
        -I name:easywrt-addon-speedtest -I version:1.1.0-r20 -I arch:noarch \
        -I description:'EasyWRT bad digest guard test' \
        -I 'depends:luci-theme-easywrt' >/dev/null
    "$apk_tool" verify --allow-untrusted "$work/baddigest-speedtest.apk" >/dev/null
fi
python3 - "$root/packaging/build-pilot.py" "$work/baddep-wifi.ipk" "$work/baddigest-speedtest.ipk" <<'PY'
import importlib.util
import pathlib
import sys
spec = importlib.util.spec_from_file_location('build_pilot', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
noop = b'#!/bin/sh\nexit 0\n'
scripts = {'postinst': noop, 'prerm': noop, 'postrm': noop}
module.build_ipk(
    pathlib.Path(sys.argv[2]), 'easywrt-wifi', '1.1.0-r20',
    'luci-theme-easywrt, missing-easywrt-test-dep',
    'EasyWRT bad dependency guard test',
    {'usr/share/easywrt-test-bad-dep': b'bad-dependency-guard-test\n'},
    scripts,
)
module.build_ipk(
    pathlib.Path(sys.argv[3]), 'easywrt-addon-speedtest', '1.1.0-r20',
    'luci-theme-easywrt',
    'EasyWRT bad digest guard test',
    {'usr/share/easywrt-test-bad-digest': b'bad-digest-guard-test\n'},
    scripts,
)
PY

mkdir -p "$work/stage/etc" "$work/stage/r20"
cp "$root/runtime/migration-guest.sh" "$work/stage/etc/rc.local"
chmod 755 "$work/stage/etc/rc.local"
cp "$root/packaging/pilot/stage-install.sh" "$work/stage/stage-install.sh"
chmod 755 "$work/stage/stage-install.sh"
cp "$root/packages/$r19_file" "$work/stage/r19-core.$ext"
for old_rel in 1 6 15 16 17 18 3; do
    if [ "$pm" = apk ]; then
        cp "$root/packages/$( [ "$old_rel" = 3 ] && echo luci-theme-easywrt-1.0.0-r3.apk || echo luci-theme-easywrt-1.1.0-r$old_rel.apk )" "$work/stage/r$old_rel-core.apk"
    else
        cp "$root/packages/$( [ "$old_rel" = 3 ] && echo luci-theme-easywrt_1.0.0-r3_all.ipk || echo luci-theme-easywrt_1.1.0-r${old_rel}_all.ipk )" "$work/stage/r$old_rel-core.ipk"
    fi
done
for item in \
    "core:luci-theme-easywrt" \
    "wifi:easywrt-wifi" \
    "multiap:easywrt-multiap" \
    "speedtest:easywrt-addon-speedtest" \
    "adguard:easywrt-addon-adguard" \
    "usteer:easywrt-addon-usteer" \
    "traffic:easywrt-addon-traffic" \
    "latency:easywrt-addon-latency" \
    "clientid:easywrt-addon-clientid" \
    "chanai:easywrt-addon-chanai" \
    "dns-activity:easywrt-addon-dns-activity" \
    "history:easywrt-addon-history" \
    "analytics:easywrt-addon-analytics" \
    "cloud:easywrt-addon-cloud" \
    "storage:easywrt-addon-storage" \
    "sqm:easywrt-addon-sqm" \
    "parental:easywrt-addon-parental" \
    "catalog:easywrt-pilot-catalog"; do
    short=${item%%:*}
    pkg=${item#*:}
    if [ "$pm" = apk ]; then
        cp "$work/r20/$pkg-1.1.0-r20.apk" "$work/stage/r20-$short.apk"
        cp "$work/r20/$pkg-1.1.0-r20.apk" "$work/stage/r20/$pkg-1.1.0-r20.apk"
    else
        cp "$work/r20/${pkg}_1.1.0-r20_all.ipk" "$work/stage/r20-$short.ipk"
        cp "$work/r20/${pkg}_1.1.0-r20_all.ipk" "$work/stage/r20/${pkg}_1.1.0-r20_all.ipk"
    fi
done
cp "$work/baddep-wifi.$ext" "$work/stage/baddep-wifi.$ext"
cp "$work/baddigest-speedtest.$ext" "$work/stage/baddigest-speedtest.$ext"

gzip -dc "$rootfs" > "$work/ram"
(
    cd "$work/stage"
    find . | cpio -o -H newc
) >> "$work/ram"
set +e
"$boot" "$kernel" "$work/ram" | tee "$work/console.log"
boot_rc=${PIPESTATUS[0]}
set -e
if [ "$boot_rc" -ne 0 ] || grep -q 'EASYWRT_FAIL' "$work/console.log" ||
   grep -q '^EASYWRT_MIGRATION_FINDINGS ' "$work/console.log" ||
   ! grep -q 'EASYWRT_PASS EASYWRT_MIGRATION_PASS' "$work/console.log"; then
    echo "migration rehearsal failed for $pm (boot rc $boot_rc)" >&2
    tail -80 "$work/console.log" >&2 || true
    exit 1
fi
echo "migration rehearsal passed for $pm"
