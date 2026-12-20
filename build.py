"""Build a deterministic EasyWRT FILES overlay from the vendored, portable sources."""
from gzip import GzipFile
from io import BytesIO
from pathlib import Path
import tarfile

ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / 'overlay'
EXEC = ('etc/uci-defaults/', 'etc/init.d/', 'usr/sbin/', 'usr/libexec/')


def main():
    output = ROOT / 'dist/easywrt-files.tar.gz'
    output.parent.mkdir(exist_ok=True)
    with GzipFile(str(output), 'wb', mtime=0) as gz, tarfile.open(fileobj=gz, mode='w') as tar:
        for file in sorted(SOURCE.rglob('*')):
            name = file.relative_to(SOURCE).as_posix()
            if file.is_symlink() or any(part.startswith('.') for part in Path(name).parts):
                raise SystemExit(f'Unexpected file: {name}')
            if not file.is_file():
                continue
            data = file.read_bytes()
            if data.startswith((b'\x7fELF', b'\x1bucb')):
                raise SystemExit(f'Not portable: {name}')
            info = tarfile.TarInfo(name)
            info.mode = 0o755 if name.startswith(EXEC) else 0o644
            info.size = len(data)
            tar.addfile(info, BytesIO(data))
    print(output)


if __name__ == '__main__':
    main()
