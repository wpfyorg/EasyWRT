#!/bin/sh
# macOS: Xcode CLI tools, Python 3, pkg-config and Homebrew openssl@3.
set -eu
umask 022
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
work=$(cd "$work" && pwd -P)
rev=b5a31c0d865342ad80be10d68f1bb3d3ad9b0866 # OpenWrt 25.12 apk-tools 3.0.5
src=$work/apk-tools-$rev
curl -fsSL --retry 3 "https://codeload.github.com/alpinelinux/apk-tools/tar.gz/$rev" -o "$work/src.tgz"
echo "598056e338fa96af030b0f6f2127cc7df151e6f078b0e44a5cae95cc4bba1f79  $work/src.tgz" | shasum -a 256 -c -
tar xzf "$work/src.tgz" -C "$work"
python3 -m venv "$work/env"
export PATH="$work/env/bin:$PATH"
python -m pip install -q meson==1.12.1 ninja==1.13.2
if command -v brew >/dev/null; then
    export PKG_CONFIG_PATH="$(brew --prefix openssl@3)/lib/pkgconfig:${PKG_CONFIG_PATH:-}"
fi
# Only this disposable mkpkg emits root:root without fakeroot or sudo.
python - "$src/src/app_mkpkg.c" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1])
s = p.read_text()
for field, ident in [('user', 'uid'), ('group', 'gid')]:
    expr = f'apk_id_cache_resolve_{field}(idc, fi.{ident})'
    assert s.count(expr) == 2
    s = s.replace(expr, 'APK_BLOB_STRLIT("root")')
p.write_text(s)
PY
meson setup "$work/build" "$src" -Dlua=disabled -Dhelp=disabled -Dpython=disabled -Dtests=disabled -Ddocs=disabled -Durl_backend=wget -Dzstd=disabled
ninja -C "$work/build" --quiet
apk=$work/build/src/apk
name=luci-theme-easywrt
version=${VERSION:-$(sh install.sh --version)}
file=$name-$version.apk
mkdir "$work/files" "$work/check"
tar xzf dist/easywrt-files.tar.gz -C "$work/files"
export SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-1704067200}
pre_upgrade=$work/deactivate-upgrade.sh
{ printf '#!/bin/sh\nEASYWRT_PACKAGE_UPGRADE=1\nexport EASYWRT_PACKAGE_UPGRADE\n'; sed '1d' packaging/deactivate.sh; } > "$pre_upgrade"
chmod +x "$pre_upgrade"
"$apk" mkpkg --no-xattrs --compression deflate -F "$work/files" -o "$work/$file" \
    -I "name:$name" -I "version:$version" -I arch:noarch \
    -I 'description:EasyWRT for LuCI; recognition based on lookout by Rohit Meshram (https://github.com/TheRohit/lookout)' -I 'depends:luci-base luci-mod-status luci-theme-bootstrap luci-app-package-manager rpcd-mod-ucode uhttpd-mod-ubus usign' \
    -s post-install:packaging/activate.sh -s post-upgrade:packaging/activate.sh \
    -s pre-upgrade:"$pre_upgrade" \
    -s pre-deinstall:packaging/deactivate.sh -s post-deinstall:packaging/removed.sh
"$apk" verify --allow-untrusted "$work/$file"
"$apk" adbdump "$work/$file" > "$work/info"
for line in "name: $name" "version: $version" 'arch: noarch' '- luci-base' '- luci-app-package-manager' 'post-install:' 'post-upgrade:' 'pre-upgrade:' 'pre-deinstall:'; do
    grep -F -- "$line" "$work/info"
done
if grep -E 'xattrs:| (user|group): ' "$work/info" | grep -v ': root$'; then exit 1; fi
(cd "$work/check" && "$apk" extract --allow-untrusted --no-chown "$work/$file")
diff -r "$work/files" "$work/check"
test -x "$work/check/etc/uci-defaults/99-easywrt"
mv "$work/$file" dist/
echo "Verified unsigned dist/$file"
