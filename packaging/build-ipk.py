"""Build an OpenWrt opkg package from the same allowlisted overlay as the APK."""
import gzip
import os
import re
import subprocess
from io import BytesIO
from pathlib import Path
import tarfile

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / 'dist'
NAME = 'luci-theme-easywrt'
VERSION = os.environ.get('VERSION') or subprocess.check_output(
    ['sh', ROOT / 'install.sh', '--version'], text=True).strip()
if not re.fullmatch(r'[0-9][0-9A-Za-z.+~-]*', VERSION):
    raise ValueError('Invalid IPK version')


def archive(entries):
    out = BytesIO()
    with tarfile.open(fileobj=out, mode='w', format=tarfile.GNU_FORMAT) as tar:
        # opkg needs explicit directory records before it can unpack files.
        parents = {str(p) for name, _, _ in entries for p in Path(name).parents if str(p) != '.'}
        for path in sorted(parents):
            directory = tarfile.TarInfo('./' + path + '/')
            directory.type, directory.mode = tarfile.DIRTYPE, 0o755
            tar.addfile(directory)
        for name, mode, data in entries:
            member = tarfile.TarInfo('./' + name)
            member.mode, member.size = mode, len(data)
            tar.addfile(member, BytesIO(data))
    return gzip.compress(out.getvalue(), mtime=0)


with tarfile.open(DIST / 'easywrt-files.tar.gz') as overlay:
    files = [(f.name, f.mode, overlay.extractfile(f).read()) for f in overlay if f.isfile()]
control = f'''Package: {NAME}
Version: {VERSION}
Architecture: all
Depends: luci-base, luci-mod-status, luci-theme-bootstrap, luci-app-package-manager, rpcd-mod-ucode, uhttpd-mod-ubus, usign
Section: luci
Maintainer: EasyWRT <53978924+wpfyorg@users.noreply.github.com>
Installed-Size: {sum(len(data) for _, _, data in files)}
Description: EasyWRT for LuCI; recognition based on lookout by Rohit Meshram (https://github.com/TheRohit/lookout)
'''
meta = archive([
    ('control', 0o644, control.encode()),
    ('conffiles', 0o644, ''.join('/' + path + '\n' for path, _, _ in files if path.startswith('etc/config/')).encode()),
    ('postrm', 0o755, (ROOT / 'packaging/removed.sh').read_bytes()),
    ('postinst', 0o755, (ROOT / 'packaging/activate.sh').read_bytes()),
    ('prerm', 0o755, (ROOT / 'packaging/deactivate.sh').read_bytes()),
])
package = DIST / f'{NAME}_{VERSION}_all.ipk'
package.write_bytes(archive([
    ('debian-binary', 0o644, b'2.0\n'),
    ('control.tar.gz', 0o644, meta),
    ('data.tar.gz', 0o644, archive(files)),
]))
print(package)
