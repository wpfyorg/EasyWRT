#!/bin/sh
# Optional separate Linux x86_64 build. Never writes to any router.
set -eu
[ "$(uname -sm)" = 'Linux x86_64' ] || { echo 'Requires Linux x86_64' >&2; exit 1; }
[ "$(id -u)" != 0 ] || { echo 'Use an unprivileged build account.' >&2; exit 1; }
root=$(cd "$(dirname "$0")/.." && pwd)
archive=openwrt-imagebuilder-25.12.6-mediatek-filogic.Linux-x86_64.tar.zst
profile=jiorouter_ax6000-jidu6j01
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
curl -fSL --retry 3 "https://downloads.openwrt.org/releases/25.12.6/targets/mediatek/filogic/$archive" -o builder.tar.zst
echo '8ce0da1e2fb3d0454ebeb1e3df5705f2145e09ffe6f00d5077c18369719daf83  builder.tar.zst' | sha256sum -c -
mkdir builder files
tar --zstd -xf builder.tar.zst --strip-components=1 -C builder
tar -xzf "$root/dist/easywrt-files.tar.gz" -C files
cd builder
make info > "$work/profiles"
grep -F "$profile:" "$work/profiles"
make image PROFILE="$profile" FILES="$work/files" EXTRA_IMAGE_NAME=easywrt \
    PACKAGES='luci luci-mod-status luci-theme-bootstrap luci-app-package-manager luci-app-attendedsysupgrade'
mkdir -p "$root/dist/imagebuilder"
cp -R bin/targets/mediatek/filogic/. "$root/dist/imagebuilder/"
echo 'Lab images only. Verify recovery and RAM boot on the exact board before considering flash.'
