"""Verify the exact Jio release and compare key runtime files to the smoke VM."""
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import tarfile

from PySquashfsImage import SquashFsImage

ROOT = Path(__file__).resolve().parents[1]
PREFIX = 'openwrt-25.12.6-mediatek-filogic-jiorouter_ax6000-jidu6j01-'
# downloads.openwrt.org/releases/25.12.6/targets/mediatek/filogic/sha256sums
HASHES = {
    'initramfs-kernel': '16227e90fdde6669a8b71de5bec8020f980065bbee843101ace2004e1892de76',
    'squashfs-sysupgrade': 'd00a6abc8795e1ffb877b67e945d91c70dbd1d739cb6a1669a844febef72d703',
}
FILES = [
    'usr/share/ucode/luci/dispatcher.uc', 'usr/share/ucode/luci/runtime.uc',
    'usr/share/ucode/luci/template/header.ut', 'usr/share/ucode/luci/template/footer.ut',
    'www/luci-static/resources/luci.js', 'www/luci-static/resources/ui.js',
    'www/luci-static/resources/view/package-manager.js', 'usr/libexec/package-manager-call',
    'usr/share/luci/menu.d/luci-app-package-manager.json',
    'usr/share/rpcd/acl.d/luci-app-package-manager.json', 'etc/uci-defaults/30_luci-theme-bootstrap',
]


def main():
    for kind, digest in HASHES.items():
        path = ROOT / (PREFIX + kind + '.bin')
        if sha256(path.read_bytes()).hexdigest() != digest:
            raise SystemExit(f'Unexpected target: {path}')
        print('Verified', path.name)
    target = ROOT / (PREFIX + 'squashfs-sysupgrade.bin')
    with tarfile.open(target, 'r:') as archive:
        offset = archive.getmember('sysupgrade-jiorouter_ax6000-jidu6j01/root').offset_data
    image = SquashFsImage.from_file(str(target), offset=offset)
    files = {x.path.lstrip('/'): x for x in image.root.riter() if x.is_file}
    for dep in ('luci-base', 'luci-mod-status', 'luci-theme-bootstrap', 'luci-app-package-manager'):
        if f'lib/apk/packages/{dep}.list' not in files:
            raise SystemExit(f'Missing dependency on Jio: {dep}')
    route = json.loads(files[FILES[8]].read_bytes())['admin/system/package-manager']
    if route['action']['path'] != 'package-manager' or 'usr/bin/apk' not in files:
        raise SystemExit('Unexpected package manager')
    print('Jio dependencies, APK and Software route verified')
    vm = ROOT / '.work/runtime/openwrt-25.12.6-armsr-armv8-rootfs.cpio.gz'
    if not vm.exists():
        print('VM comparison skipped: run runtime/smoke.sh first')
        return
    for name in FILES:
        guest = subprocess.check_output(['tar', '-xOf', vm, name])
        if files[name].read_bytes() != guest:
            raise SystemExit(f'Jio differs from test runtime: {name}')
    print(f'{len(FILES)} Jio LuCI and package manager files match the smoke VM byte for byte')


if __name__ == '__main__':
    main()
