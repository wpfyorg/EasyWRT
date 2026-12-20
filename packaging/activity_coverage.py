"""Measure named service matches offline. Pass local, one-domain-per-line benchmarks."""
import argparse
from pathlib import Path
from activity_catalog import build


def evaluate(file, services):
    sites = {line.strip().lower().rstrip('.') for line in file.read_text().splitlines() if line.strip()}
    named = related = 0
    for host in sites:
        labels = host.split('.')
        for i in range(len(labels) - 1):
            match = services.get('.'.join(labels[i:]))
            if match:
                named += 1
                if match[1] in ('advertising', 'infrastructure', 'hosting'):
                    related += 1
                break
    print(f'{file.name}: {named}/{len(sites)} named matches; {related} of those hosting, infrastructure or ads; {len(sites)-named} unmatched')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('files', nargs='+', type=Path)
    services = build()['services']
    for path in parser.parse_args().files:
        evaluate(path, services)
