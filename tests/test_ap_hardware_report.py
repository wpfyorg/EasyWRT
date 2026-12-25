import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
LIB = ROOT / 'overlay/usr/libexec'
SHARE = ROOT / 'overlay/usr/share/easywrt'
BINS = sorted(ROOT.glob('.work/ctest*/ucode'))


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class HardwareReportTest(unittest.TestCase):
    def parse(self, raw):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'raw'
            path.write_text(raw)
            out = subprocess.check_output([
                str(BINS[-1]), '-L', str(BINS[-1].parent / '*.so'),
                str(LIB / 'easywrt-ap-report.uc'), str(path)
            ])
            return json.loads(out)

    def test_legacy_mesh_signal_requires_a_single_peer(self):
        report = 'EMPTY\nNET\nM mesh0 02:00:00:00:00:05\nHMS mesh0 -65\n'
        self.assertEqual(self.parse(report)['hardware']['mesh'], [
            {'device': 'mesh0', 'peer': '02:00:00:00:00:05', 'signal': -65}])
        multi = self.parse(report + 'M mesh0 02:00:00:00:00:06\n')
        self.assertNotIn('mesh', multi.get('hardware', {}))

    def test_hardware_fields_optional_and_validated(self):
        base = ('S 3600 1000 400 0.10 0.20 0.30 2048 8192 512 4096\n'
                '{"ssid":"Office","channel":6}\n'
                '{"clients":{"aa:bb:cc:dd:ee:ff":{"assoc":true,"signal":-55}}}\n'
                'NET\n'
                'HM Xiaomi Redmi Router AX6000\n'
                'HC ARMv8 Processor rev 4\n'
                'HT 45.5\n'
                'HO 123456789\n'
                'HK 25.12.6 6.6.93\n'
                'HR phy0-ap0 2g 6 20 -95 25 2\n'
                'HR phy1-ap0 5g 36 80 -92 12 0\n'
                'HR bad 9g 999 -1 1 200 -1\n'
                'HMS mesh0 02:00:00:00:00:05 -70\n'
                'HMS mesh0 02:00:00:00:00:06 -67\n'
                'HMS mesh0 02:00:00:00:00:05 -60\n'
                'HMS mesh0 bad -55\n'
                'HMS bad 5\n'
                'HCRC lan1 7\n'
                'HCRC lan1 nope\n')
        out = self.parse(base)
        self.assertEqual(len(out['clients']), 1)
        self.assertEqual(out['hardware'], {
            'model': 'Xiaomi Redmi Router AX6000',
            'cpu': 'ARMv8 Processor rev 4',
            'temperature': 45.5,
            'overlayFree': 123456789,
            'release': '25.12.6',
            'kernel': '6.6.93',
            'radios': [
                {'device': 'phy0-ap0', 'band': '2.4 GHz', 'channel': 6, 'width': 20,
                 'noise': -95, 'busy': 25, 'clients': 2},
                {'device': 'phy1-ap0', 'band': '5 GHz', 'channel': 36, 'width': 80,
                 'noise': -92, 'busy': 12, 'clients': 0}
            ],
            'mesh': [
                {'device': 'mesh0', 'peer': '02:00:00:00:00:05', 'signal': -70},
                {'device': 'mesh0', 'peer': '02:00:00:00:00:06', 'signal': -67}
            ],
            'crc': {'lan1': 7},
            'memoryUsed': 600 * 1024,
            'memoryTotal': 1000 * 1024
        })

    def test_old_reports_and_missing_fields_stay_compatible(self):
        out = self.parse('EMPTY\nNET\nV 25.12.6 ready mediatek/filogic vendor,ap\n')
        self.assertTrue(out['online'])
        self.assertNotIn('hardware', out)
        self.assertEqual(out['version'], '25.12.6')

        out = self.parse('S 3600 1000 400 0.10 0.20 0.30 2048 8192 512 4096\nEMPTY\nNET\n')
        self.assertEqual(out['hardware'], {'memoryUsed': 600 * 1024, 'memoryTotal': 1000 * 1024})

        out = self.parse('EMPTY\nNET\nHT 200\nHR wlan0 2g - - - - -\nHCRC lan1 3\n')
        self.assertEqual(out['hardware'], {'radios': [{'device': 'wlan0', 'band': '2.4 GHz'}],
                                           'crc': {'lan1': 3}})

    def test_enroll_report_script_syntax_and_hardware_collection(self):
        template = (SHARE / 'ap-enroll.sh').read_text()
        start = template.index("tr '\\n' ' ' <<'REPORT'\n") + len("tr '\\n' ' ' <<'REPORT'\n")
        end = template.index('\nREPORT\n', start)
        script = '#!/bin/sh\n' + template[start:end].replace('\n', ' ') + '\n'
        for tag in ['HM $m', 'HC $c', 'HT ', 'HO $o', 'HK $rel $ker',
                    'print "HR"', 'print "HMS"', 'HCRC']:
            self.assertIn(tag, script)
        subprocess.run(['sh', '-n'], input=script, text=True, check=True)


class EnrollReportParsingTest(unittest.TestCase):
    def test_survey_dump_ap_clients_mesh_and_managed_uplink(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            net = tmp / 'net'
            for device in ('phy0-ap0', 'phy0-ap1', 'phy0-sta0', 'mesh0'):
                (net / device / 'phy80211').mkdir(parents=True)

            table = {
                ('dev', 'phy0-ap0', 'link'): '',
                ('dev', 'phy0-ap0', 'info'):
                    'Interface phy0-ap0\n\ttype AP\n\twiphy 0\n'
                    '\tchannel 6 (2437 MHz), width: 20 MHz, center1: 2437 MHz\n',
                ('dev', 'phy0-ap1', 'info'):
                    'Interface phy0-ap1\n\ttype AP\n\twiphy 0\n\tchannel 6 (2437 MHz), width: 20 MHz\n',
                ('dev', 'phy0-ap1', 'station', 'dump'):
                    'Station 02:00:00:00:00:03 (on phy0-ap1)\n',
                ('dev', 'phy0-ap0', 'survey', 'dump'):
                    'Survey data from phy0-ap0\n'
                    '\tfrequency:\t\t2412 MHz\n'
                    '\tnoise:\t\t-92 dBm\n'
                    '\tchannel active time:\t1000 ms\n'
                    '\tchannel busy time:\t100 ms\n'
                    'Survey data from phy0-ap0\n'
                    '\tfrequency:\t\t2437 MHz [in use]\n'
                    '\tnoise:\t\t-95 dBm\n'
                    '\tchannel active time:\t1000 ms\n'
                    '\tchannel busy time:\t250 ms\n',
                ('dev', 'phy0-ap0', 'station', 'dump'):
                    'Station 02:00:00:00:00:01 (on phy0-ap0)\n'
                    '\tsignal:  \t-55 [-60, -55] dBm\n'
                    'Station 02:00:00:00:00:02 (on phy0-ap0)\n'
                    '\tsignal:  \t-65 dBm\n',
                ('dev', 'phy0-sta0', 'link'):
                    'Connected to 02:aa:bb:cc:dd:ee (on phy0-sta0)\n\tSSID: Upstream\n',
                ('dev', 'phy0-sta0', 'info'):
                    'Interface phy0-sta0\n\ttype managed\n\twiphy 0\n'
                    '\tchannel 6 (2437 MHz), width: 20 MHz, center1: 2437 MHz\n',
                ('dev', 'phy0-sta0', 'survey', 'dump'):
                    'Survey data from phy0-sta0\n'
                    '\tfrequency:\t\t2437 MHz [in use]\n'
                    '\tnoise:\t\t-90 dBm\n'
                    '\tchannel active time:\t1000 ms\n'
                    '\tchannel busy time:\t100 ms\n',
                ('dev', 'phy0-sta0', 'station', 'dump'):
                    'Station 02:aa:bb:cc:dd:ee (on phy0-sta0)\n'
                    '\tsignal:  \t-50 dBm\n',
                ('dev', 'mesh0', 'link'): '',
                ('dev', 'mesh0', 'info'):
                    'Interface mesh0\n\ttype mesh point\n'
                    '\tchannel 36 (5180 MHz), width: 80 MHz, center1: 5210 MHz\n',
                ('dev', 'mesh0', 'survey', 'dump'):
                    'Survey data from mesh0\n'
                    '\tfrequency:\t\t5180 MHz [in use]\n'
                    '\tnoise:\t\t-98 dBm\n'
                    '\tchannel active time:\t2000 ms\n'
                    '\tchannel busy time:\t300 ms\n',
                ('dev', 'mesh0', 'station', 'dump'):
                    'Station 02:00:00:00:00:05 (on mesh0)\n'
                    '\tsignal:  \t-60 dBm\n\tmesh plink:\tESTAB\n'
                    'Station 02:00:00:00:00:06 (on mesh0)\n'
                    '\tsignal:  \t-55 dBm\n\tmesh plink:\tESTAB\n'
                    'Station 02:00:00:00:00:07 (on mesh0)\n'
                    '\tsignal:  \t-70 dBm\n',
            }

            bin_dir = tmp / 'bin'
            bin_dir.mkdir()
            iw = bin_dir / 'iw'
            iw.write_text(
                '#!' + sys.executable + '\n'
                'import sys\n'
                'TABLE = ' + repr(table) + '\n'
                'key = tuple(sys.argv[1:])\n'
                'if key in TABLE:\n'
                '    sys.stdout.write(TABLE[key])\n'
                'else:\n'
                '    sys.exit(1)\n')
            iw.chmod(0o755)

            template = (SHARE / 'ap-enroll.sh').read_text()
            start = template.index("tr '\\n' ' ' <<'REPORT'\n") + len("tr '\\n' ' ' <<'REPORT'\n")
            end = template.index('\nREPORT\n', start)
            script = '#!/bin/sh\n' + template[start:end].replace('\n', ' ') + '\n'
            script = (script.replace('/bin/ubus', 'true')
                      .replace('/sys/class/net', str(net))
                      .replace('/etc/openwrt_release', str(tmp / 'missing-release'))
                      .replace('/tmp/sysinfo/model', str(tmp / 'missing-model'))
                      .replace('/tmp/sysinfo/board_name', str(tmp / 'missing-board'))
                      .replace('ip -4 route show default', 'true'))
            path = tmp / 'report.sh'
            path.write_text(script)
            env = dict(os.environ, PATH=str(bin_dir) + os.pathsep + os.environ.get('PATH', ''))
            result = subprocess.run(['sh', str(path)], capture_output=True, text=True, env=env)
            self.assertEqual(result.returncode, 0, result.stderr)

            lines = result.stdout.splitlines()
            hr = {}
            for line in lines:
                fields = line.split()
                if fields and fields[0] == 'HR':
                    hr[fields[1]] = fields
            self.assertEqual(set(hr), {'phy0', 'mesh0'})
            self.assertEqual(hr['phy0'], ['HR', 'phy0', '2g', '6', '20', '-95', '25', '3'])
            self.assertEqual(hr['mesh0'], ['HR', 'mesh0', '5g', '36', '80', '-98', '15', '-'])
            self.assertIn('W phy0-sta0 02:aa:bb:cc:dd:ee', lines)
            self.assertIn('M mesh0 02:00:00:00:00:05', lines)
            self.assertIn('M mesh0 02:00:00:00:00:06', lines)
            self.assertNotIn('M mesh0 02:00:00:00:00:07', lines)
            self.assertIn('HMS mesh0 02:00:00:00:00:05 -60', lines)
            self.assertIn('HMS mesh0 02:00:00:00:00:06 -55', lines)
            self.assertNotIn('HMS mesh0 02:00:00:00:00:07', lines)

    def test_temperature_loop_skips_invalid_and_out_of_range_sensors(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            thermal = tmp / 'thermal'
            (thermal / 'thermal_zone0').mkdir(parents=True)
            (thermal / 'thermal_zone0/temp').write_text('200000\n')
            (thermal / 'thermal_zone1').mkdir(parents=True)
            (thermal / 'thermal_zone1/temp').write_text('not-a-number\n')
            hwmon = tmp / 'hwmon'
            (hwmon / 'hwmon0').mkdir(parents=True)
            (hwmon / 'hwmon0/temp1_input').write_text('52000\n')

            template = (SHARE / 'ap-enroll.sh').read_text()
            start = template.index("tr '\\n' ' ' <<'REPORT'\n") + len("tr '\\n' ' ' <<'REPORT'\n")
            end = template.index('\nREPORT\n', start)
            script = '#!/bin/sh\n' + template[start:end].replace('\n', ' ') + '\n'
            script = (script.replace('/bin/ubus', 'true')
                      .replace('/sys/class/thermal', str(thermal))
                      .replace('/sys/class/hwmon', str(hwmon))
                      .replace('/sys/class/net', str(tmp / 'net'))
                      .replace('/etc/openwrt_release', str(tmp / 'missing-release'))
                      .replace('/tmp/sysinfo/model', str(tmp / 'missing-model'))
                      .replace('/tmp/sysinfo/board_name', str(tmp / 'missing-board'))
                      .replace('ip -4 route show default', 'true'))
            path = tmp / 'report.sh'
            path.write_text(script)
            result = subprocess.run(['sh', str(path)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('HT 52.0', result.stdout.splitlines())

            (hwmon / 'hwmon0/temp1_input').write_text('200000\n')
            result = subprocess.run(['sh', str(path)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse(any(line.startswith('HT ') for line in result.stdout.splitlines()))

    def test_ap_report_edge_cases_keep_records_and_omit_unknowns(self):
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            net = tmp / 'net'
            for device in ('phy0-ap0', 'phy1-ap0', 'phy2-ap0'):
                (net / device / 'phy80211').mkdir(parents=True)

            table = {
                ('dev', 'phy0-ap0', 'link'): '',
                ('dev', 'phy0-ap0', 'info'):
                    'Interface phy0-ap0\n\ttype AP\n'
                    '\tchannel 36 (5180 MHz), width: 80+80 MHz, center1: 5210 MHz\n',
                ('dev', 'phy0-ap0', 'survey', 'dump'):
                    'Survey data from phy0-ap0\n'
                    '\tfrequency:\t\t5180 MHz [in use]\n'
                    '\tnoise:\t\t-92 dBm\n'
                    '\tchannel active time:\t1000 ms\n',
                ('dev', 'phy0-ap0', 'station', 'dump'): '',
                ('dev', 'phy1-ap0', 'link'): '',
                ('dev', 'phy1-ap0', 'info'):
                    'Interface phy1-ap0\n\ttype AP\n'
                    '\tchannel 6 (2437 MHz)\n'
                    '\twidth: 160 MHz\n',
                ('dev', 'phy1-ap0', 'survey', 'dump'):
                    'Survey data from phy1-ap0\n'
                    '\tfrequency:\t\t2437 MHz [in use]\n'
                    '\tnoise:\t\t-95 dBm\n'
                    '\tchannel active time:\t1000 ms\n'
                    '\tchannel busy time:\t250 ms\n',
                ('dev', 'phy2-ap0', 'link'): '',
                ('dev', 'phy2-ap0', 'info'):
                    'Interface phy2-ap0\n\ttype AP\n\tchannel 6\n',
                ('dev', 'phy2-ap0', 'survey', 'dump'):
                    'Survey data from phy2-ap0\n'
                    '\tnoise:\t\t-90 dBm\n'
                    '\tchannel active time:\t1000 ms\n'
                    '\tchannel busy time:\t100 ms\n'
                    'Survey data from phy2-ap0\n'
                    '\tnoise:\t\t-91 dBm\n'
                    '\tchannel active time:\t1000 ms\n'
                    '\tchannel busy time:\t200 ms\n',
                ('dev', 'phy2-ap0', 'station', 'dump'): '',
            }

            bin_dir = tmp / 'bin'
            bin_dir.mkdir()
            iw = bin_dir / 'iw'
            iw.write_text(
                '#!' + sys.executable + '\n'
                'import sys\n'
                'TABLE = ' + repr(table) + '\n'
                'key = tuple(sys.argv[1:])\n'
                'if key in TABLE:\n'
                '    sys.stdout.write(TABLE[key])\n'
                'else:\n'
                '    sys.exit(1)\n')
            iw.chmod(0o755)

            template = (SHARE / 'ap-enroll.sh').read_text()
            self.assertIn('df -Pk / /tmp', template)
            self.assertIn('df -Pk /overlay', template)
            start = template.index("tr '\\n' ' ' <<'REPORT'\n") + len("tr '\\n' ' ' <<'REPORT'\n")
            end = template.index('\nREPORT\n', start)
            script = '#!/bin/sh\n' + template[start:end].replace('\n', ' ') + '\n'
            script = (script.replace('/bin/ubus', 'true')
                      .replace('/sys/class/net', str(net))
                      .replace('/etc/openwrt_release', str(tmp / 'missing-release'))
                      .replace('/tmp/sysinfo/model', str(tmp / 'missing-model'))
                      .replace('/tmp/sysinfo/board_name', str(tmp / 'missing-board'))
                      .replace('ip -4 route show default', 'true'))
            path = tmp / 'report.sh'
            path.write_text(script)
            env = dict(os.environ, PATH=str(bin_dir) + os.pathsep + os.environ.get('PATH', ''))
            result = subprocess.run(['sh', str(path)], capture_output=True, text=True, env=env)
            self.assertEqual(result.returncode, 0, result.stderr)

            hr = {}
            for line in result.stdout.splitlines():
                fields = line.split()
                if fields and fields[0] == 'HR':
                    hr[fields[1]] = fields
            self.assertEqual(hr['phy0-ap0'], ['HR', 'phy0-ap0', '5g', '36', '-', '-92', '-', '0'])
            self.assertEqual(hr['phy1-ap0'], ['HR', 'phy1-ap0', '2g', '6', '160', '-95', '25', '-'])
            self.assertEqual(hr['phy2-ap0'], ['HR', 'phy2-ap0', '-', '6', '-', '-', '-', '0'])


if __name__ == '__main__':
    unittest.main()
