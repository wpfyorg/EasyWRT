#!/usr/bin/env python3
"""Build the offline country index read by /usr/share/ucode/cortex/geoip.uc.

  tools/build-geoip.py INPUT.csv OUTDIR

Writes OUTDIR/geoip4.bin and OUTDIR/geoip6.bin. Copy both to
/etc/easywrt-analytics/ on the router, owned by root, mode 0644, inside a
root-owned directory that is not writable by group or others (0755/0700).

Input is a local CSV file you provide; nothing is downloaded. Accepted forms:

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
lowercase, stored uppercase). Rows with an empty code are skipped. Ranges
must not overlap; adjacent ranges with the same code are merged. Invalid
rows fail the build with their line number. An ambiguous or malformed first
row is rejected rather than guessed. Empty lines and comment lines starting
with '#' are ignored.

Binary layout (big-endian):
  header: magic "EWGEO1\\0\\0" (8 bytes) + record count (uint32)
  IPv4 record: start(4) end(4) code(2)        = 10 bytes
  IPv6 record: start(16) end(16) code(2)      = 34 bytes
"""
import csv
import ipaddress
import os
import re
import struct
import sys
import tempfile

MAGIC = b'EWGEO1\0\0'
HEADER = struct.Struct('>8sI')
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
            if not raw_code:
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


def encode(rows, width):
    chunks = [HEADER.pack(MAGIC, len(rows))]
    fmt = '>%ds%ds2s' % (width, width)
    for start, end, code in rows:
        chunks.append(struct.pack(fmt, start.to_bytes(width, 'big'), end.to_bytes(width, 'big'), code.encode('ascii')))
    return b''.join(chunks)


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
    if len(argv) != 3 or argv[1] in ('-h', '--help'):
        print(__doc__.strip(), file=sys.stderr)
        return 2
    src, outdir = argv[1], argv[2]
    try:
        v4, v6 = load(src)
        v4 = compact(v4)
        v6 = compact(v6)
        os.makedirs(outdir, exist_ok=True)
        write_atomic(outdir, 'geoip4.bin', encode(v4, 4))
        write_atomic(outdir, 'geoip6.bin', encode(v6, 16))
    except (OSError, ValueError) as exc:
        print('build-geoip: %s' % exc, file=sys.stderr)
        return 1
    print('wrote %d IPv4 and %d IPv6 ranges to %s' % (len(v4), len(v6), outdir))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
