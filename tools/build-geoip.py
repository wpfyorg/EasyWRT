#!/usr/bin/env python3
"""Build the offline country index read by /usr/share/ucode/cortex/geoip.uc.

  tools/build-geoip.py INPUT.csv OUTDIR
  tools/build-geoip.py --asn DBIP-ASN-LITE.csv OUTDIR

The --asn form writes providers.bin from DB-IP ASN Lite (CC BY 4.0).
Each boundary references one length-prefixed UTF-8 provider name by offset.

Writes OUTDIR/geoip.bin. The router downloads the published copy
(packages/geoip/geoip.bin.gz) on request, or copy it by hand to
/etc/easywrt-analytics/geoip.bin, owned by root, mode 0600 or 0644, inside a
root-owned directory that is not writable by group or others (0755/0700).
To publish: gzip -9 -n geoip.bin, then sha256sum geoip.bin.gz > geoip.bin.gz.sha256.

Input is a local CSV file you provide, such as the DB-IP Country Lite CSV
(https://db-ip.com/db/download/ip-to-country-lite, CC BY 4.0). Accepted forms:

  * Headerless three-column country CSV:
        start,end,code
        e.g. 1.0.0.0,1.0.0.255,AU
  * Headerless DB-IP City Lite CSV (four or more columns):
        start,end,continent,country,...
        e.g. 1.0.0.0,1.0.0.255,NA,US,...
    The third column is a continent code (NA means North America), not the
    country; the country code is the fourth column. Extra columns are ignored.
  * Any CSV with a header row naming start, end and country-code columns:
    ip_start/ip_end/country_code, also accepting start/end/code,
    ip_from/ip_to, iso2/country, in any order. Other columns are ignored.

Rows may mix IPv4 and IPv6. start and end must be the same family and
start <= end; code is a two-letter ISO 3166-1 alpha-2 code (upper- or
lowercase, stored uppercase). Rows with an empty code or ZZ (unknown) are skipped. Ranges
must not overlap; adjacent ranges with the same code are merged. Invalid
rows fail the build with their line number. An ambiguous or malformed first
row is rejected rather than guessed. Empty lines and comment lines starting
with '#' are ignored.

Binary layout (big-endian), a boundary list per family:
  header: magic "EWGEO2\\0\\0" (8), IPv4 count n4 (u32), IPv6 count n6 (u32),
          country count nc (u8)
  country table: nc two-letter codes; index 1 is the first, 0 means unknown
  IPv4: n4 sorted starts (4 bytes each), then n4 country indexes (1 byte each)
  IPv6: n6 sorted starts of the top 64 bits (8 bytes each), then n6 indexes
Each start begins a run that lasts until the next start. Gaps get index 0
and adjacent runs with the same country are merged. IPv6 is keyed on /64
prefixes: a /64 shared by several ranges takes the first range's country.
"""
import csv
import ipaddress
import os
from pathlib import Path
import re
import struct
import sys
import tempfile

MAGIC = b'EWGEO2\0\0'
HEADER = struct.Struct('>8sIIB')
CODE_RE = re.compile(r'^[A-Za-z]{2}$')
START_NAMES = ('start', 'ip_start', 'ip_from')
END_NAMES = ('end', 'ip_end', 'ip_to')
CODE_NAMES = ('code', 'country_code', 'iso2', 'country')
CONTINENT_CODES = ('AF', 'AN', 'AS', 'EU', 'NA', 'OC', 'SA')


def fail(msg):
    raise ValueError(msg)


def header_columns(row):
    names = [c.strip().lower() for c in row]
    def find(options):
        for i, name in enumerate(names):
            if name in options:
                return i
        return None
    return find(START_NAMES), find(END_NAMES), find(CODE_NAMES)


def is_header(row):
    names = [c.strip().lower() for c in row]
    if names and names[0] in START_NAMES:
        return True
    try:
        ipaddress.ip_address(row[0].strip())
        return False
    except ValueError:
        return True


def load(path):
    v4, v6 = [], []
    with open(path, newline='', encoding='utf-8-sig') as fh:
        reader = csv.reader(fh, strict=True)
        cols = None
        first = True
        while True:
            try:
                row = next(reader)
            except StopIteration:
                break
            except csv.Error as exc:
                fail('%s:%d: malformed CSV: %s' % (path, reader.line_num, exc))
            lineno = reader.line_num
            if not row or not any(c.strip() for c in row):
                continue
            if row[0].lstrip().startswith('#'):
                continue
            if first:
                first = False
                sc, ec, cc = header_columns(row)
                if sc is not None and ec is not None and cc is not None:
                    cols = (sc, ec, cc)
                    continue
                if is_header(row):
                    fail('%s:%d: header must name start, end and country_code columns' % (path, lineno))
                if len(row) == 3:
                    cols = (0, 1, 2)
                elif len(row) >= 4:
                    if row[2].strip().upper() not in CONTINENT_CODES:
                        fail('%s:%d: ambiguous headerless row: expected start,end,code or DB-IP City Lite start,end,continent,country,...' % (path, lineno))
                    cols = (0, 1, 3)
                else:
                    fail('%s:%d: expected start,end,code' % (path, lineno))
            if len(row) <= max(cols):
                fail('%s:%d: expected start,end,code' % (path, lineno))
            raw_start, raw_end, raw_code = (row[cols[0]].strip(), row[cols[1]].strip(), row[cols[2]].strip())
            if not raw_code or raw_code.upper() == 'ZZ':
                continue
            if not CODE_RE.match(raw_code):
                fail('%s:%d: invalid country code %r' % (path, lineno, raw_code))
            code = raw_code.upper()
            try:
                start = ipaddress.ip_address(raw_start)
                end = ipaddress.ip_address(raw_end)
            except ValueError:
                fail('%s:%d: invalid IP range %r-%r' % (path, lineno, raw_start, raw_end))
            if start.version != end.version:
                fail('%s:%d: mixed IPv4/IPv6 range' % (path, lineno))
            if start > end:
                fail('%s:%d: range start after end' % (path, lineno))
            (v4 if start.version == 4 else v6).append((int(start), int(end), code))
    return v4, v6


def compact(rows):
    rows.sort(key=lambda r: (r[0], r[1]))
    out = []
    for start, end, code in rows:
        if out:
            pstart, pend, pcode = out[-1]
            if start <= pend:
                fail('overlapping ranges at %s' % ipaddress.ip_address(start))
            if start == pend + 1 and code == pcode:
                out[-1] = (pstart, end, pcode)
                continue
        out.append((start, end, code))
    if len(out) > 0xFFFFFFFF:
        fail('too many ranges')
    return out


def boundaries(rows, shift, bits):
    """Turn sorted, merged ranges into [start, code] runs; None is unknown."""
    out = []
    def add(key, code):
        # A later boundary inside an already used /64 does not split it.
        while out and key <= out[-1][0] and out[-1][1] is None:
            out.pop()
        if (out and key <= out[-1][0]) or (not out and code is None):
            return
        if out and out[-1][1] == code:
            return
        out.append([key, code])
    step = (1 << shift) - 1
    for start, end, code in rows:
        add(start >> shift, code)
        after = (end + 1 + step) >> shift
        if after < 1 << bits:
            add(after, None)
    return out


def encode(v4, v6):
    codes = sorted({c for _, c in v4 + v6 if c})
    if len(codes) > 255:
        fail('too many country codes')
    index = {c: i + 1 for i, c in enumerate(codes)}
    chunks = [HEADER.pack(MAGIC, len(v4), len(v6), len(codes))]
    chunks += [c.encode('ascii') for c in codes]
    for runs, width in ((v4, 4), (v6, 8)):
        chunks += [k.to_bytes(width, 'big') for k, _ in runs]
        chunks.append(bytes(index.get(c, 0) for _, c in runs))
    return b''.join(chunks)


def provider_index(path):
    names = Path(__file__).resolve().parents[1] / 'overlay/usr/share/cortex/asn-names.tsv'
    brands = dict(line.split('\t', 1) for line in names.read_text().splitlines() if '\t' in line)
    v4, v6 = [], []
    with open(path, encoding='utf-8-sig', newline='') as fh:
        for first, last, asn, org in csv.reader(fh, strict=True):
            start, end = ipaddress.ip_address(first), ipaddress.ip_address(last)
            if start.version != end.version or start > end or not asn.isdecimal():
                fail('invalid provider range: ' + first)
            name = brands.get(asn) or re.sub(r'(?i),? (?:Inc\.?|LLC|Ltd\.?|Limited)$', '', org.strip())
            if name and asn != '0':
                (v4 if start.version == 4 else v6).append((int(start), int(end), name))
    runs4 = boundaries(compact(v4), 0, 32)
    runs6 = boundaries(compact(v6), 0, 128)
    data = bytearray(struct.pack('>8sII', b'EWNET001', len(runs4), len(runs6)))
    labels = bytearray(b'\0')
    offsets = {None: 0}
    for runs, width in ((runs4, 4), (runs6, 16)):
        for key, name in runs:
            data.extend(key.to_bytes(width, 'big'))
        for _, name in runs:
            if name not in offsets:
                offsets[name] = len(labels)
                raw = name[:60].encode()
                labels.append(len(raw))
                labels.extend(raw)
            data.extend(struct.pack('>I', offsets[name]))
    return data + labels


def write_atomic(outdir, name, data):
    fd, tmp = tempfile.mkstemp(prefix=name + '.', dir=outdir)
    try:
        with os.fdopen(fd, 'wb') as fh:
            fh.write(data)
        os.chmod(tmp, 0o644)
        os.replace(tmp, os.path.join(outdir, name))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def main(argv):
    if len(argv) == 4 and argv[1] == '--asn':
        os.makedirs(argv[3], exist_ok=True)
        write_atomic(argv[3], 'providers.bin', provider_index(argv[2]))
        return 0
    if len(argv) != 3 or argv[1] in ('-h', '--help'):
        print(__doc__.strip(), file=sys.stderr)
        return 2
    src, outdir = argv[1], argv[2]
    try:
        v4, v6 = load(src)
        v4 = boundaries(compact(v4), 0, 32)
        v6 = boundaries(compact(v6), 64, 64)
        data = encode(v4, v6)
        os.makedirs(outdir, exist_ok=True)
        write_atomic(outdir, 'geoip.bin', data)
    except (OSError, ValueError) as exc:
        print('build-geoip: %s' % exc, file=sys.stderr)
        return 1
    print('wrote %d IPv4 and %d IPv6 boundaries (%d bytes) to %s' % (len(v4), len(v6), len(data), os.path.join(outdir, 'geoip.bin')))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
