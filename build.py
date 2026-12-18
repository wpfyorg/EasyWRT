"""Build an ImageBuilder FILES overlay, never a flashable image."""
from gzip import GzipFile
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import tarfile

from PySquashfsImage import SquashFsImage

ROOT = Path(__file__).resolve().parent
DONOR = ROOT / 'openwrt-econet-en7528-nokia_g-2425g-squashfs-sysupgrade.bin'
DIGEST = '0cecb0ea47432de9bccbe985c1042b3e10c59684f79bcf01e14c3fec96916cc7'
ASSETS = {'cascade.css', 'icons.svg', 'fonts/GoogleSans-Latin.woff2', 'fonts/OFL.txt'}
ASSETS.update(f'ifc/{name}.svg' for name in 'alias bridge port tunnel vlan vpn vrf wifi-off wifi'.split())


def main():
    if sha256(DONOR.read_bytes()).hexdigest() != DIGEST:
        raise SystemExit('Unexpected donor firmware; review assets before changing the digest.')
    with tarfile.open(DONOR, 'r:') as archive:
        offset = archive.getmember('sysupgrade-nokia_g-2425g/root').offset_data
    image = SquashFsImage.from_file(str(DONOR), offset=offset)
    prefix = '/www/luci-static/cortex/'
    files = {item.path[len(prefix):]: item.read_bytes() for item in image.root.riter()
             if item.is_file and item.path.startswith(prefix) and item.path[len(prefix):] in ASSETS}
    if files.keys() != ASSETS:
        raise SystemExit(f'Missing assets: {ASSETS - files.keys()}')

    output = ROOT / 'dist/easywrt-files.tar.gz'
    output.parent.mkdir(exist_ok=True)
    payload = {'www/luci-static/easywrt/' + name: data for name, data in files.items()}
    for file in (ROOT / 'overlay').rglob('*'):
        if file.is_symlink():
            raise SystemExit(f'Unexpected symlink: {file}')
        if file.is_file():
            name = file.relative_to(ROOT / 'overlay').as_posix()
            if name in payload or any(part.startswith('.') for part in Path(name).parts):
                raise SystemExit(f'Unexpected overlay file: {name}')
            payload[name] = file.read_bytes()

    # Do not propagate workstation ownership, modes or mtimes to the router.
    with GzipFile(str(output), 'wb', mtime=0) as gz, tarfile.open(fileobj=gz, mode='w') as tar:
        for name, data in sorted(payload.items()):
            info = tarfile.TarInfo(name)
            info.mode = 0o755 if name == 'etc/uci-defaults/99-easywrt' else 0o644
            info.size = len(data)
            tar.addfile(info, BytesIO(data))
    print(output)


if __name__ == '__main__':
    main()
