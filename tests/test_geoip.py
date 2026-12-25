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


def decode(tmp, name, width):
    data = (Path(tmp) / 'out' / name).read_bytes()
    count = int.from_bytes(data[8:12], 'big')
    records = []
    off = 12
    for _ in range(count):
        start = int.from_bytes(data[off:off + width], 'big')
        end = int.from_bytes(data[off + width:off + 2 * width], 'big')
        code = data[off + 2 * width:off + 2 * width + 2].decode('ascii')
        records.append((start, end, code))
        off += 2 * width + 2
    return records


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
            v4 = (Path(tmp) / 'out/geoip4.bin').read_bytes()
            v6 = (Path(tmp) / 'out/geoip6.bin').read_bytes()
            self.assertEqual(v4[:8], b'EWGEO1\0\0')
            self.assertEqual(int.from_bytes(v4[8:12], 'big'), 2)
            self.assertEqual(len(v4), 12 + 2 * 10)
            self.assertEqual(int.from_bytes(v6[8:12], 'big'), 1)
            self.assertEqual(len(v6), 12 + 1 * 34)
            self.assertEqual([r[2] for r in decode(tmp, 'geoip4.bin', 4)], ['AU', 'CN'])
            self.assertEqual([r[2] for r in decode(tmp, 'geoip6.bin', 16)], ['US'])

    def test_three_columns_without_header(self):
        with tempfile.TemporaryDirectory() as tmp:
            res = build(tmp, '192.0.2.0,192.0.2.255,JP\n')
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual([r[2] for r in decode(tmp, 'geoip4.bin', 4)], ['JP'])

    def test_headerless_dbip_city_lite_reads_country_fourth(self):
        with tempfile.TemporaryDirectory() as tmp:
            res = build(tmp,
                        '1.0.0.0,1.0.0.255,NA,US,California,Los Angeles,34.05,-118.24\n'
                        '1.0.1.0,1.0.1.255,OC,AU,Queensland,Brisbane\n'
                        '2001:db8::,2001:db8::ff,NA,US,California\n')
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual([r[2] for r in decode(tmp, 'geoip4.bin', 4)], ['US', 'AU'])
            self.assertEqual([r[2] for r in decode(tmp, 'geoip6.bin', 16)], ['US'])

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
                self.assertFalse((Path(tmp) / 'out/geoip4.bin').exists())


    def test_rejects_unterminated_csv_field_without_replacing_indexes(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / 'out'
            out.mkdir()
            (out / 'geoip4.bin').write_bytes(b'OLD4')
            (out / 'geoip6.bin').write_bytes(b'OLD6')
            res = build(tmp, 'start,end,code,note\n'
                             '1.0.0.0,1.0.0.255,AU,"unfinished\n'
                             '1.1.1.0,1.1.1.255,AU,note\n')
            self.assertNotEqual(res.returncode, 0)
            self.assertIn(':3:', res.stderr)
            self.assertEqual((out / 'geoip4.bin').read_bytes(), b'OLD4')
            self.assertEqual((out / 'geoip6.bin').read_bytes(), b'OLD6')

    def test_csv_error_reports_physical_line_number(self):
        with tempfile.TemporaryDirectory() as tmp:
            res = build(tmp, 'start,end,code,note\n'
                             '1.0.0.0,1.0.0.255,AU,"multi\nline note"\n'
                             'not-an-ip,1.0.1.255,AU,note\n')
            self.assertNotEqual(res.returncode, 0)
            self.assertIn(':4:', res.stderr)
            self.assertFalse((Path(tmp) / 'out/geoip4.bin').exists())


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

    def test_lookup_boundaries_and_validation(self):
        for binary in BINS:
            with self.subTest(binary=binary), tempfile.TemporaryDirectory() as tmp:
                res = build(tmp, '1.0.0.0,1.0.0.255,AU\n'
                                 '1.0.1.0,1.0.1.255,AU\n'
                                 '1.0.2.0,1.0.2.255,CN\n'
                                 '2001:db8::,2001:db8::ff,US\n'
                                 '2001:db8::100,2001:db8::1ff,US\n')
                self.assertEqual(res.returncode, 0, res.stderr)
                for name in ('geoip4.bin', 'geoip6.bin'):
                    shutil.copyfile(Path(tmp) / 'out' / name, Path(tmp) / name)
                out = self.run_ucode(binary, tmp, '''
import { lookup, available } from 'geoip';
let cases = [
 ['1.0.0.0', 'AU'], ['1.0.0.128', 'AU'], ['1.0.1.255', 'AU'], ['1.0.2.5', 'CN'],
 ['1.0.3.1', null], ['255.255.255.255', null], ['2001:db8::1', 'US'],
 ['2001:db8:0:0:0:0:0:ff', 'US'], ['2001:db8::1ff', 'US'], ['2001:db8::200', null],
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

                # A valid empty IPv6 index still makes the pair available.
                with tempfile.TemporaryDirectory() as only4:
                    res = build(only4, '192.0.2.0,192.0.2.255,JP\n')
                    self.assertEqual(res.returncode, 0, res.stderr)
                    for name in ('geoip4.bin', 'geoip6.bin'):
                        shutil.copyfile(Path(only4) / 'out' / name, Path(only4) / name)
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
                for name in ('geoip4.bin', 'geoip6.bin'):
                    shutil.copyfile(Path(tmp) / 'out' / name, Path(tmp) / name)
                v4 = Path(tmp) / 'geoip4.bin'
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
