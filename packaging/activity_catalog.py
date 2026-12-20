"""Build the offline EasyWRT service index and multi-label public suffix rules."""
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / 'catalog'
OUTPUT = ROOT / 'overlay/usr/share/easywrt/activity.json'


def build():
    psl, icann = set(), set()
    version = None
    for line in (DATA / 'public_suffix_list.dat').read_text().splitlines():
        if 'END ICANN DOMAINS' in line:
            icann = psl.copy()
        if line.startswith('// VERSION: '):
            version = line.split(': ', 1)[1]
        if not line or line.startswith('//') or '.' not in line:
            continue  # the prevailing one-label suffix is implicit
        psl.add(line.encode('idna').decode('ascii'))
    names, services = set(), {}
    for row in (DATA / 'services.tsv').read_text().splitlines():
        if not row or row.startswith('#'):
            continue
        name, category, domains = row.split('\t')
        if not name or name in names or not domains.strip() or not re.fullmatch('[a-z0-9_-]+', category):
            raise ValueError(row)
        names.add(name)
        for host in domains.split():
            if host in services or host in icann or not re.fullmatch(r'(?:[a-z0-9][a-z0-9-]*\.)+[a-z0-9-]+', host):
                raise ValueError(f'Invalid, duplicate or public suffix: {host} ({name})')
            services[host] = [name, category]
    return dict(count=len(names), services=services, suffixes=sorted(psl), version=version,
                notice='Public Suffix List (IDNA, multi-label rules), MPL-2.0; see activity-notices.txt')


if __name__ == '__main__':
    data = build()
    result = json.dumps(data, separators=(',', ':'), sort_keys=True, ensure_ascii=False) + '\n'
    if '--check' in sys.argv:
        if OUTPUT.read_text() != result:
            sys.exit('Run python3 packaging/activity_catalog.py to rebuild the catalog')
    else:
        OUTPUT.write_text(result)
    print(data['count'], 'services;', len(data['services']), 'domain suffixes;', len(data['suffixes']), 'PSL rules')
