import gzip
import hashlib
import ipaddress
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'tools/build-geoip.py'
MODULE = ROOT / 'overlay/usr/share/ucode/cortex/geoip.uc'
BINS = sorted(ROOT.glob('.work/ctest*/ucode'))


def build(tmp, csv_text):
    src = Path(tmp) / 'input.csv'
    out = Path(tmp) / 'out'
    src.write_text(csv_text)
    return subprocess.run([sys.executable, str(SCRIPT), str(src), str(out)],
                          capture_output=True, text=True)


def decode(tmp):
    data = (Path(tmp) / 'out' / 'geoip.bin').read_bytes()
    assert data[:8] == b'EWGEO2\0\0'
    n4 = int.from_bytes(data[8:12], 'big')
    n6 = int.from_bytes(data[12:16], 'big')
    nc = data[16]
    off = 17
    codes = [None] + [data[off + 2 * i:off + 2 * i + 2].decode('ascii') for i in range(nc)]
    off += 2 * nc
    out = []
    for count, width in ((n4, 4), (n6, 8)):
        starts = [int.from_bytes(data[off + width * i:off + width * (i + 1)], 'big') for i in range(count)]
        off += width * count
        out.append([(s, codes[data[off + i]]) for i, s in enumerate(starts)])
        off += count
    assert off == len(data)
    return out


def ip(text):
    return int(ipaddress.ip_address(text))


def p64(text):
    return ip(text) >> 64


class ConverterTest(unittest.TestCase):
    def test_builds_header_formats_and_merges(self):
        with tempfile.TemporaryDirectory() as tmp:
            res = build(tmp, 'ip_start,ip_end,continent_name,country_code\n'
                             '1.0.0.0,1.0.0.255,Oceania,au\n'
                             '1.0.1.0,1.0.1.255,Oceania,AU\n'
                             '1.0.2.0,1.0.2.255,Asia,CN\n'
                             '2.0.0.0,2.0.0.255,Asia,\n'
                             '2001:db8::,2001:db8::ff,NA,US\n'
                             '2001:db8::100,2001:db8::1ff,NA,US\n')
            self.assertEqual(res.returncode, 0, res.stderr)
            v4, v6 = decode(tmp)
            self.assertEqual(v4, [(ip('1.0.0.0'), 'AU'), (ip('1.0.2.0'), 'CN'), (ip('1.0.3.0'), None)])
            self.assertEqual(v6, [(p64('2001:db8::'), 'US'), (p64('2001:db8:0:1::'), None)])

    def test_gaps_zz_and_shared_prefixes(self):
        with tempfile.TemporaryDirectory() as tmp:
            res = build(tmp, '0.0.0.0,0.255.255.255,ZZ\n'
                             '1.0.0.0,1.0.0.255,AU\n'
                             '1.0.1.0,1.0.1.255,ZZ\n'
                             '1.0.2.0,1.0.2.255,AU\n'
                             '255.255.255.0,255.255.255.255,US\n'
                             '2001:db8::,2001:db8::ff,US\n'
                             '2001:db8::100,2001:db8::1ff,CA\n'
                             '2001:db8:0:1::,2001:db8:0:1:ffff:ffff:ffff:ffff,CA\n')
            self.assertEqual(res.returncode, 0, res.stderr)
            v4, v6 = decode(tmp)
            self.assertEqual(v4, [(ip('1.0.0.0'), 'AU'), (ip('1.0.1.0'), None),
                                  (ip('1.0.2.0'), 'AU'), (ip('1.0.3.0'), None),
                                  (ip('255.255.255.0'), 'US')])
            # The first range owns a shared /64; the next /64 continues as CA.
            self.assertEqual(v6, [(p64('2001:db8::'), 'US'), (p64('2001:db8:0:1::'), 'CA'),
                                  (p64('2001:db8:0:2::'), None)])

    def test_three_columns_without_header(self):
        with tempfile.TemporaryDirectory() as tmp:
            res = build(tmp, '192.0.2.0,192.0.2.255,JP\n')
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(decode(tmp), [[(ip('192.0.2.0'), 'JP'), (ip('192.0.3.0'), None)], []])

    def test_headerless_dbip_city_lite_reads_country_fourth(self):
        with tempfile.TemporaryDirectory() as tmp:
            res = build(tmp,
                        '1.0.0.0,1.0.0.255,NA,US,California,Los Angeles,34.05,-118.24\n'
                        '1.0.1.0,1.0.1.255,OC,AU,Queensland,Brisbane\n'
                        '2001:db8::,2001:db8::ff,NA,US,California\n')
            self.assertEqual(res.returncode, 0, res.stderr)
            v4, v6 = decode(tmp)
            self.assertEqual([c for _, c in v4], ['US', 'AU', None])
            self.assertEqual([c for _, c in v6], ['US', None])

    def test_rejects_invalid_input(self):
        cases = [
            '1.0.0.10,1.0.0.1,US\n',
            '1.0.0.0,1.0.0.255,USA\n',
            '1.0.0.0,1.0.0.255,U1\n',
            '1.0.0.0,1.0.0.255,ß\n',
            '1.0.0.0,1.0.0.255,é\n',
            'not-an-ip,1.0.0.1,US\n',
            '1.0.0.0,2001:db8::1,US\n',
            '1.0.0.0,1.0.0.255,US\n1.0.0.100,1.0.0.200,CN\n',
            '1.0.0.0,1.0.0.255\n',
            '1.0.0.0,1.0.0.255,US,CA\n',
            '1.0.0.0,1.0.0.255,NA,USA\n',
            'start,end,foo\n1.0.0.0,1.0.0.255,US\n',
            'not-a-header,bar,baz\n',
            '1.0.0.0,1.0.0.255,NA,US\n1.0.1.0,1.0.1.255,NA\n',
        ]
        for text in cases:
            with self.subTest(text=text), tempfile.TemporaryDirectory() as tmp:
                res = build(tmp, text)
                self.assertNotEqual(res.returncode, 0)
                self.assertFalse((Path(tmp) / 'out/geoip.bin').exists())


    def test_rejects_unterminated_csv_field_without_replacing_indexes(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / 'out'
            out.mkdir()
            (out / 'geoip.bin').write_bytes(b'OLD')
            res = build(tmp, 'start,end,code,note\n'
                             '1.0.0.0,1.0.0.255,AU,"unfinished\n'
                             '1.1.1.0,1.1.1.255,AU,note\n')
            self.assertNotEqual(res.returncode, 0)
            self.assertIn(':3:', res.stderr)
            self.assertEqual((out / 'geoip.bin').read_bytes(), b'OLD')

    def test_csv_error_reports_physical_line_number(self):
        with tempfile.TemporaryDirectory() as tmp:
            res = build(tmp, 'start,end,code,note\n'
                             '1.0.0.0,1.0.0.255,AU,"multi\nline note"\n'
                             'not-an-ip,1.0.1.255,AU,note\n')
            self.assertNotEqual(res.returncode, 0)
            self.assertIn(':4:', res.stderr)
            self.assertFalse((Path(tmp) / 'out/geoip.bin').exists())


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class LookupTest(unittest.TestCase):
    def run_ucode(self, binary, base, expr):
        src = MODULE.read_text()
        src = src.replace("const DIR = '/etc/easywrt-analytics';", f"const DIR = '{base}';")
        src = src.replace('st.uid == 0', f'st.uid == {os.getuid()}').replace('st.uid != 0', f'st.uid != {os.getuid()}')
        mod = Path(base) / 'geoip.uc'
        mod.write_text(src)
        return subprocess.check_output(
            [str(binary), '-L', str(binary.parent / '*.so'), '-L', str(Path(base) / '*.uc'), '-e', expr],
            timeout=5, text=True)

    def test_providers(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / 'asn.csv'
            src.write_text('1.1.1.0,1.1.1.255,13335,"Cloudflare, Inc."\n'
                           '2001:db8::1,2001:db8::f,64512,Example LLC\n')
            subprocess.run([sys.executable, str(SCRIPT), '--asn', str(src), tmp], check=True)
            for binary in BINS:
                result = self.run_ucode(binary, tmp, """
import * as g from 'geoip';
print(sprintf('%J', [g.providersAvailable(), g.provider('1.1.1.0'), g.provider('1.1.1.255'),
 g.provider('1.1.2.0'), g.provider('2001:db8::1'), g.provider('2001:db8::10'), g.provider('ff02::4150')]));
""")
                self.assertEqual(json.loads(result), [True, 'Cloudflare', 'Cloudflare', None, 'Example', None, None])
            (Path(tmp) / 'providers.bin').write_bytes(b'broken')
            for binary in BINS:
                result = self.run_ucode(binary, tmp, """
import * as g from 'geoip';
print(sprintf('%J', [g.providersAvailable(), g.provider('1.1.1.1')]));
""")
                self.assertEqual(json.loads(result), [False, None])

    def test_lookup_boundaries_and_validation(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                res = build(tmp, '1.0.0.0,1.0.0.255,AU\n'
                                 '1.0.1.0,1.0.1.255,AU\n'
                                 '1.0.2.0,1.0.2.255,CN\n'
                                 '2001:db8::,2001:db8::ff,US\n'
                                 '2001:db8::100,2001:db8::1ff,US\n'
                                 'ff02::,ff02::ffff,CH\n')
                self.assertEqual(res.returncode, 0, res.stderr)
                shutil.copyfile(Path(tmp) / 'out/geoip.bin', Path(tmp) / 'geoip.bin')
                out = self.run_ucode(binary, tmp, '''
import { lookup, available } from 'geoip';
let cases = [
 ['1.0.0.0', 'AU'], ['1.0.0.128', 'AU'], ['1.0.1.255', 'AU'], ['1.0.2.5', 'CN'],
 ['1.0.3.1', null], ['255.255.255.255', null], ['2001:db8::1', 'US'],
 ['2001:db8:0:0:0:0:0:ff', 'US'], ['2001:db8::1ff', 'US'], ['2001:db8::200', 'US'], ['2001:db8:0:1::', null],
 ['0.255.255.255', null], ['1.0.0.0', 'AU'], ['::', null], ['ffff::', null], ['ff02::4150', null],
 ['', null], ['1.2.3', null], ['01.2.3.4', null], ['256.1.1.1', null],
 [null, null], [':::', null], ['1::2::3', null], ['1:2:3:4:5:6:7:8:9', null],
 ['1:2:3:4:5:6:7', null], ['::ffff:1.2.3.4', null]
];
print(sprintf('%J', { available: available(), results: map(cases, function(c) { return lookup(c[0]); }),
  expected: map(cases, function(c) { return c[1]; }) }));
''')
                data = json.loads(out)
                self.assertTrue(data['available'])
                self.assertEqual(data['results'], data['expected'])

                # A valid empty IPv6 list still makes the index available.
                with tempfile.TemporaryDirectory() as only4:
                    res = build(only4, '192.0.2.0,192.0.2.255,JP\n')
                    self.assertEqual(res.returncode, 0, res.stderr)
                    shutil.copyfile(Path(only4) / 'out/geoip.bin', Path(only4) / 'geoip.bin')
                    out = self.run_ucode(binary, only4, '''
import { lookup, available } from 'geoip';
print(sprintf('%J', { available: available(), v4: lookup('192.0.2.1'), v6: lookup('2001:db8::1') }));
''')
                    data = json.loads(out)
                    self.assertTrue(data['available'])
                    self.assertEqual(data['v4'], 'JP')
                    self.assertIsNone(data['v6'])

    def test_rejects_missing_or_tampered_index(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                out = self.run_ucode(binary, tmp, '''
import { lookup, available } from 'geoip';
print(sprintf('%J', [available(), lookup('1.0.0.1')]));
''')
                self.assertEqual(json.loads(out), [False, None])

                res = build(tmp, '1.0.0.0,1.0.0.255,US\n')
                self.assertEqual(res.returncode, 0, res.stderr)
                shutil.copyfile(Path(tmp) / 'out/geoip.bin', Path(tmp) / 'geoip.bin')
                v4 = Path(tmp) / 'geoip.bin'
                original = v4.read_bytes()

                v4.write_bytes(original[:-1])
                out = self.run_ucode(binary, tmp, '''
import { lookup, available } from 'geoip';
print(sprintf('%J', [available(), lookup('1.0.0.1')]));
''')
                self.assertEqual(json.loads(out), [False, None])

                v4.write_bytes(b'BROKEN00' + original[8:])
                out = self.run_ucode(binary, tmp, '''
import { lookup, available } from 'geoip';
print(sprintf('%J', [available(), lookup('1.0.0.1')]));
''')
                self.assertEqual(json.loads(out), [False, None])

                v4.write_bytes(original)
                v4.chmod(0o666)
                out = self.run_ucode(binary, tmp, '''
import { lookup, available } from 'geoip';
print(sprintf('%J', [available(), lookup('1.0.0.1')]));
''')
                self.assertEqual(json.loads(out), [False, None])


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class DownloadTest(unittest.TestCase):
    """download() with uclient-fetch and sha256sum replaced by local stubs."""

    def run_download(self, binary, tmp, payload, digest=None, full=False):
        tmp = Path(tmp)
        served, stubs, etc, work = tmp / 'served', tmp / 'bin', tmp / 'etc', tmp / 'work'
        for d in (served, stubs, etc):
            d.mkdir()
        etc.chmod(0o700)
        gz = gzip.compress(payload)
        (served / 'geoip.bin.gz').write_bytes(gz)
        digest = digest or hashlib.sha256(gz).hexdigest()
        (served / 'geoip.bin.gz.sha256').write_text(digest + '  geoip.bin.gz\n')
        (stubs / 'uclient-fetch').write_text(
            '#!/bin/sh\nwhile [ $# -gt 1 ]; do [ "$1" = -O ] && out=$2; shift; done\n'
            f'cp "{served}/${{1##*/}}" "$out"\n')
        (stubs / 'sha256sum').write_text('#!/bin/sh\nexec shasum -a 256 "$@"\n')
        if full:
            (stubs / 'df').write_text('#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\n'
                                      'echo "/dev/root 1000 990 10 99% /"\n')
        for f in stubs.iterdir():
            f.chmod(0o755)
        src = MODULE.read_text()
        src = src.replace("const DIR = '/etc/easywrt-analytics';", f"const DIR = '{etc}';")
        src = src.replace("const WORK = '/tmp/easywrt-geoip';", f"const WORK = '{work}';")
        src = src.replace('st.uid == 0', f'st.uid == {os.getuid()}').replace('st.uid != 0', f'st.uid != {os.getuid()}')
        (tmp / 'geoip.uc').write_text(src)
        env = dict(os.environ, PATH=f'{stubs}:{os.environ["PATH"]}')
        out = subprocess.check_output(
            [str(binary), '-L', str(binary.parent / '*.so'), '-L', str(tmp / '*.uc'), '-e', '''
import * as g from 'geoip';
g.download();
print(sprintf('%J', { job: g.job(), running: g.running(), available: g.available(), au: g.lookup('1.0.0.1') }));
'''], timeout=20, text=True, env=env)
        return json.loads(out), etc

    def built(self, tmp):
        res = build(tmp, '1.0.0.0,1.0.0.255,AU\n')
        self.assertEqual(res.returncode, 0, res.stderr)
        return (Path(tmp) / 'out/geoip.bin').read_bytes()

    def test_installs_verified_file(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                data, etc = self.run_download(binary, tmp, self.built(tmp))
                self.assertEqual(data['job']['state'], 'done', data)
                self.assertEqual(data['job']['size'], len(self.built(tmp)))
                self.assertFalse(data['running'])
                self.assertTrue(data['available'])
                self.assertEqual(data['au'], 'AU')
                self.assertEqual((etc / 'geoip.bin').stat().st_mode & 0o777, 0o600)
                self.assertEqual(sorted(p.name for p in etc.iterdir()), ['geoip.bin'])

    def test_rejects_bad_checksum_and_contents(self):
        for binary in BINS:
            for payload, digest, error in ((None, '0' * 64, 'checksum'), (b'EWGEO1\0\0junk', None, 'invalid')):
                with self.subTest(binary=binary, error=error), tempfile.TemporaryDirectory() as tmp:
                    data, etc = self.run_download(binary, tmp, payload or self.built(tmp), digest)
                    self.assertEqual(data['job']['state'], 'error')
                    self.assertEqual(data['job']['error'], error)
                    self.assertFalse(data['available'])
                    self.assertEqual(list(etc.iterdir()), [])

    def test_refuses_when_storage_is_full(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                data, etc = self.run_download(binary, tmp, self.built(tmp), full=True)
                self.assertEqual(data['job']['state'], 'error')
                self.assertIn(data['job']['error'], ('memory', 'space'))
                self.assertEqual(data['job']['free'], 10240)
                self.assertGreater(data['job']['need'], data['job']['free'])
                self.assertEqual(list(etc.iterdir()), [])
