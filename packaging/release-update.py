#!/usr/bin/env python3
"""Build and sign packages/update.json for the EasyWRT in-app updater.

The private signing key is never generated here. Pass an existing OpenWrt
usign private key with --key and its matching public key with --public-key.
The signed document lists the new release and the rollback release(s), with
SHA-256 digests for both APK and IPK packages and the changelog.
"""
import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VERSION_RE = re.compile(r'^([0-9]{1,5})\.([0-9]{1,5})\.([0-9]{1,5})-r([0-9]{1,5})$')
NAME = 'luci-theme-easywrt'
SPLIT_MODULES = {
    'wifi': ('easywrt-wifi', [NAME]),
    'multiap': ('easywrt-multiap', [NAME, 'easywrt-wifi']),
    'speedtest': ('easywrt-addon-speedtest', [NAME]),
    'adguard': ('easywrt-addon-adguard', [NAME]),
    'usteer': ('easywrt-addon-usteer', [NAME, 'easywrt-wifi']),
    'catalog': ('easywrt-pilot-catalog', [NAME]),
    'traffic': ('easywrt-addon-traffic', [NAME]),
    'latency': ('easywrt-addon-latency', [NAME]),
    'clientid': ('easywrt-addon-clientid', [NAME]),
    'chanai': ('easywrt-addon-chanai', [NAME, 'easywrt-wifi']),
    'dns-activity': ('easywrt-addon-dns-activity', [NAME]),
    'history': ('easywrt-addon-history', [NAME]),
    'analytics': ('easywrt-addon-analytics', [NAME]),
    'cloud': ('easywrt-addon-cloud', [NAME, 'easywrt-addon-storage']),
    'storage': ('easywrt-addon-storage', [NAME]),
    'sqm': ('easywrt-addon-sqm', [NAME]),
    'parental': ('easywrt-addon-parental', [NAME]),
}


def version_key(v):
    m = VERSION_RE.fullmatch(v)
    if not m:
        raise ValueError(f'Invalid version: {v}')
    return tuple(int(x) for x in m.groups())


def package_name(version, kind):
    return f'{NAME}-{version}.apk' if kind == 'apk' else f'{NAME}_{version}_all.ipk'


def package_entry(path, version, kind):
    data = Path(path).read_bytes()
    if not data:
        raise ValueError(f'Empty package: {path}')
    if len(data) > 20 * 1024 * 1024:
        raise ValueError(f'Package too large: {path}')
    return {
        'file': package_name(version, kind),
        'sha256': hashlib.sha256(data).hexdigest(),
        'size': len(data),
    }


def release_entry(version, apk, ipk):
    version_key(version)
    return {
        'apk': package_entry(apk, version, 'apk'),
        'ipk': package_entry(ipk, version, 'ipk'),
    }


def find_package(folder, version, kind):
    path = Path(folder) / package_name(version, kind)
    if not path.is_file():
        raise FileNotFoundError(f'Missing rollback package: {path}')
    return path


def module_package_name(pkg, version, kind):
    return f'{pkg}-{version}.apk' if kind == 'apk' else f'{pkg}_{version}_all.ipk'


def split_set(version, folder):
    folder = Path(folder)
    introduced = {'analytics': '1.1.0-r25', 'parental': '1.1.0-r28'}
    version_key(version)
    result = {}
    for key, (pkg, depends) in SPLIT_MODULES.items():
        # Older rollback sets need only the modules available when released.
        if key in introduced and version_key(version) < version_key(introduced[key]) and not any(
                (folder / module_package_name(pkg, version, kind)).exists() for kind in ('apk', 'ipk')):
            continue
        entry = {'package': pkg, 'version': version, 'depends': list(depends)}
        for kind in ('apk', 'ipk'):
            path = folder / module_package_name(pkg, version, kind)
            if not path.is_file():
                raise ValueError(f'Missing split package: {path}')
            data = path.read_bytes()
            if not data:
                raise ValueError(f'Empty split package: {path}')
            if len(data) > 20 * 1024 * 1024:
                raise ValueError(f'Split package too large: {path}')
            entry[kind] = {
                'file': path.name,
                'sha256': hashlib.sha256(data).hexdigest(),
                'size': len(data),
                'arch': 'all',
            }
        result[key] = entry
    return result


def build_metadata(version, apk, ipk, changelog, existing=None, rollbacks=(), packages_dir=None, sets=()):
    version_key(version)
    releases = {}
    sets_doc = {}
    if existing:
        old = json.loads(Path(existing).read_text())
        if old.get('schema') != 1 or not isinstance(old.get('releases'), dict):
            raise ValueError('Existing update.json has an unsupported format')
        for key, entry in old['releases'].items():
            version_key(key)
            releases[key] = entry
        if old.get('sets') is not None:
            if not isinstance(old['sets'], dict):
                raise ValueError('Existing update.json has an unsupported sets format')
            for key, entry in old['sets'].items():
                version_key(key)
                sets_doc[key] = entry
    for old_version in rollbacks:
        folder = Path(packages_dir or ROOT / 'packages')
        releases[old_version] = release_entry(
            old_version,
            find_package(folder, old_version, 'apk'),
            find_package(folder, old_version, 'ipk'),
        )
    releases[version] = release_entry(version, apk, ipk)
    for set_version, folder in sets:
        version_key(set_version)
        if set_version not in releases:
            raise ValueError(f'Split set version is not a listed release: {set_version}')
        sets_doc[set_version] = split_set(set_version, folder)
    if version in sets_doc:
        # Bundled updaters ignore sets. Listing them would permit a core-only migration.
        releases = {v: entry for v, entry in releases.items() if v in sets_doc}
    # r23/r24 reject unknown IDs anywhere in the feed. Analytics remains
    # available through the upgraded catalog, not as part of this transition.
    if '1.1.0-r23' in sets_doc or '1.1.0-r24' in sets_doc:
        for entry in sets_doc.values():
            entry.pop('analytics', None)
    # Older panels reject unknown IDs. Offer parental in the new catalog instead.
    if any(f'1.1.0-r{r}' in sets_doc for r in range(23, 28)):
        for entry in sets_doc.values():
            entry.pop('parental', None)
    if len(releases) > 8:
        keep = sorted(releases, key=version_key, reverse=True)[:8]
        releases = {k: releases[k] for k in keep}
        sets_doc = {k: v for k, v in sets_doc.items() if k in releases}
    text = Path(changelog).read_text()
    if not re.search(r'^##\s+\[?' + re.escape(version) + r'\]?(?:\(|\s|$)', text, re.M):
        raise ValueError(f'Changelog has no release heading for {version}')
    doc = {
        'schema': 1,
        'latest': version,
        'releases': releases,
        'changelog': text,
    }
    if sets_doc:
        doc['sets'] = sets_doc
    return doc


def sign_and_verify(meta_path, sig_path, key, public_key, usign):
    for label, path in [('private key', key), ('public key', public_key)]:
        p = Path(path)
        if not p.is_file() or not p.read_bytes():
            raise ValueError(f'Missing {label}: {p}')
    subprocess.run([usign, '-S', '-m', str(meta_path), '-s', str(key), '-x', str(sig_path)], check=True)
    subprocess.run([usign, '-V', '-m', str(meta_path), '-p', str(public_key), '-x', str(sig_path)], check=True)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--version', required=True)
    ap.add_argument('--apk', default=None)
    ap.add_argument('--ipk', default=None)
    ap.add_argument('--rollback-version', action='append', default=[])
    ap.add_argument('--packages-dir', default=str(ROOT / 'packages'))
    ap.add_argument('--changelog', default=str(ROOT / 'CHANGELOG.md'))
    ap.add_argument('--key', required=True, help='existing usign private key (never generated)')
    ap.add_argument('--public-key', required=True, help='matching usign public key for verification')
    ap.add_argument('--usign', default='usign')
    ap.add_argument('--set', action='append', default=[], metavar='VERSION=DIR',
                    help='add a signed split package set for a listed release from DIR')
    args = ap.parse_args(argv)
    sets = []
    for item in args.set:
        if '=' not in item:
            raise ValueError(f'Invalid --set value: {item}')
        set_version, folder = item.split('=', 1)
        sets.append((set_version, folder))
    version_key(args.version)
    folder = Path(args.packages_dir)
    for label, path in [('private key', args.key), ('public key', args.public_key)]:
        p = Path(path)
        if not p.is_file() or not p.read_bytes():
            raise ValueError(f'Missing {label}: {p}')
    apk = args.apk or ROOT / 'dist' / package_name(args.version, 'apk')
    ipk = args.ipk or ROOT / 'dist' / package_name(args.version, 'ipk')
    existing = folder / 'update.json'
    doc = build_metadata(args.version, apk, ipk, args.changelog,
                         existing=existing if existing.exists() else None,
                         rollbacks=args.rollback_version, packages_dir=folder,
                         sets=sets)
    folder.mkdir(parents=True, exist_ok=True)
    meta_path = existing
    meta_path.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + '\n')
    sig_path = folder / 'update.json.sig'
    try:
        sign_and_verify(meta_path, sig_path, args.key, args.public_key, args.usign)
    except Exception:
        sig_path.unlink(missing_ok=True)
        raise
    print(meta_path)
    print(sig_path)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(f'release-update: {exc}', file=sys.stderr)
        sys.exit(1)
