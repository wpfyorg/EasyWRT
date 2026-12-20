"""Generate LuCI module offline. Optional --import-tgz refreshes the pinned subset."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import tarfile
import xml.etree.ElementTree as ET

HERE = Path(__file__).resolve().parent
OUTPUT = HERE.parent / 'overlay/www/luci-static/resources/cortex/brands.js'
DATA = HERE / 'brand-icons.json'
SHA256 = '1464e8fb8cb1197b81d1d14c3d6e3361e79ab27a953c0f74f8865811401ee603'


def extract(path, slugs):
    if hashlib.sha256(path.read_bytes()).hexdigest() != SHA256:
        raise ValueError('Expected simple-icons-15.0.0.tgz')
    subset = {}
    with tarfile.open(path) as tgz:
        metadata = {i['title']: i for i in json.load(tgz.extractfile('package/data/simple-icons.json'))}
        for slug in slugs:
            root = ET.parse(tgz.extractfile(f'package/icons/{slug}.svg')).getroot()
            title = root.find('{*}title').text
            icon = metadata[title]
            if icon.get('license'):
                raise ValueError((slug, icon['license']))
            subset[slug] = {k: icon[k] for k in ('title', 'source', 'guidelines') if k in icon}
            subset[slug]['path'] = root.find('{*}path').attrib['d']
    DATA.write_text(json.dumps(subset, ensure_ascii=False, indent=2) + '\n')


def generate(archive):
    config = re.sub(r'#.*', '', (HERE / 'brands.txt').read_text())
    local, icons, aliases = re.split(r'\[(?:icons|aliases)\]', config)
    names = {re.sub('[^a-z0-9]', '', s.lower()): s.replace('_', ' ') for s in local.split()}
    if archive:
        extract(archive, icons.split())
    paths = json.loads(DATA.read_text())
    if set(paths) != set(icons.split()) or set(names) & set(paths):
        raise ValueError('Inconsistent brand sources')
    names.update({key: paths[key]['title'] for key in icons.split()})
    variants = {}
    for line in aliases.strip().splitlines():
        key, *values = line.split()
        if key not in names or key in variants:
            raise ValueError(key)
        variants[key] = [s.replace('_', ' ') for s in values]
    rows = []
    for key, name in names.items():
        path = paths.get(key, {}).get('path')
        if path is not None and not re.fullmatch(r'[Mm][MmZzLlHhVvCcSsQqTtAaEe0-9., +\-]+', path):
            raise ValueError(key)
        rows.append(json.dumps([name, key, variants.get(key, []), path], ensure_ascii=False))
    template = (HERE / 'brands.template.js').read_text()
    return template.replace('/* rows */', ',\n\t'.join(rows))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--import-tgz', type=Path)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    source = generate(args.import_tgz)
    if args.check:
        if OUTPUT.read_text() != source:
            raise SystemExit('Run python3 catalog/brands.py')
    else:
        OUTPUT.write_text(source)
