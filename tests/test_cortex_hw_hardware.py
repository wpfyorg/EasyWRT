"""cortex.hw hardware metrics: read-only, bounded fixtures, omitted unknowns."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / 'overlay/usr/share/rpcd/ucode/cortex-hw.uc'
NETDEV = ROOT / 'overlay/usr/share/ucode/cortex/netdev.uc'
ACL = ROOT / 'overlay/usr/share/rpcd/acl.d/luci-app-cortex.json'
BINS = [p for p in sorted((ROOT / '.work').glob('ctest*/ucode'), reverse=True)
        if p.is_file() and (p.parent / 'fs.so').is_file()]

UBUS = {
    'radio0': {
        'up': True, 'disabled': False,
        'config': {'band': '2g', 'channel': '6', 'htmode': 'HT20'},
        'interfaces': [
            {'ifname': 'wlan0', 'config': {'mode': 'ap'}},
            {'ifname': 'wlan0-guest', 'config': {'mode': 'ap'}},
        ],
    },
    'radio1': {
        'up': True, 'disabled': False,
        'config': {'band': '5g', 'channel': 'auto', 'htmode': 'VHT80'},
        'interfaces': [
            {'ifname': 'wlan1', 'config': {'mode': 'ap'}},
            {'ifname': 'mesh0', 'config': {'mode': 'mesh'}},
        ],
    },
    'radio2': {
        'up': False, 'disabled': True,
        'config': {'band': '6g', 'channel': '37', 'htmode': 'HE160'},
        'interfaces': [],
    },
}

IW = {
    ('dev', 'wlan0', 'info'): (
        "Interface wlan0\n\tifindex 5\n\taddr 02:00:00:00:00:00\n\ttype AP\n"
        "\tchannel 6 (2437 MHz), width: 20 MHz, center1: 2437 MHz\n"),
    ('dev', 'wlan0', 'survey', 'dump'): (
        "Survey data from wlan0\n\tfrequency:\t\t2437 MHz [in use]\n\tnoise:\t\t-95 dBm\n"
        "\tchannel active time:\t1000 ms\n\tchannel busy time:\t250 ms\n"),
    ('dev', 'wlan0', 'station', 'dump'): (
        "Station 02:00:00:00:00:01 (on wlan0)\n\tsignal:  \t-55 [-60, -55] dBm\n"
        "Station 02:00:00:00:00:02 (on wlan0)\n\tsignal:  \t-65 [-70, -65] dBm\n"),
    ('dev', 'wlan0-guest', 'station', 'dump'): (
        "Station 02:00:00:00:00:03 (on wlan0-guest)\n\tsignal:  \t-70 dBm\n"),
    ('dev', 'wlan1', 'info'): (
        "Interface wlan1\n\tifindex 6\n\tchannel 36 (5180 MHz), width: 80 MHz, center1: 5180 MHz\n"),
    ('dev', 'wlan1', 'survey', 'dump'): (
        "Survey data from wlan1\n\tfrequency:\t\t5180 MHz [in use]\n\tnoise:\t\t-98 dBm\n"
        "\tchannel active time:\t2000 ms\n\tchannel busy time:\t300 ms\n"),
    ('dev', 'wlan1', 'station', 'dump'): (
        "Station 02:00:00:00:00:04 (on wlan1)\n\tsignal:  \t-60 dBm\n"),
    ('dev', 'mesh0', 'station', 'dump'): (
        "Station 02:00:00:00:00:05 (on mesh0)\n\tsignal:  \t-60 dBm\n\tmesh plink:\tESTAB\n"
        "Station 02:00:00:00:00:06 (on mesh0)\n\tsignal:  \t-55 dBm\n\tmesh plink:\tESTAB\n"),
}


def make_fixture(tmp):
    tmp = Path(tmp)
    mod = tmp / 'mod'
    (mod / 'cortex').mkdir(parents=True)
    (mod / 'cortex/netdev.uc').write_text(NETDEV.read_text())

    (tmp / 'model').write_text('EasyWRT Test Router\n')
    (tmp / 'stat').write_text('cpu  100 0 50 850 0 0 0 0 0 0\n')
    (tmp / 'meminfo').write_text(
        'MemTotal:       102400 kB\nMemFree:         20000 kB\nMemAvailable:    30720 kB\n')
    (tmp / 'osrelease').write_text('6.6.73\n')
    (tmp / 'openwrt_release').write_text(
        "DISTRIB_ID='OpenWrt'\nDISTRIB_RELEASE='23.05.3'\n"
        "DISTRIB_DESCRIPTION='OpenWrt 23.05.3 r23809-test'\n")

    thermal = tmp / 'thermal/thermal_zone0'
    thermal.mkdir(parents=True)
    (thermal / 'temp').write_text('45000\n')
    hwmon = tmp / 'hwmon/hwmon0'
    hwmon.mkdir(parents=True)
    (hwmon / 'temp1_input').write_text('52000\n')
    (hwmon / 'name').write_text('test\n')

    net = tmp / 'net'
    for dev, count in [('lan1', '7'), ('wan', '0'), ('br-lan', '99'), ('lo', '1'), ('wlan0', '3')]:
        p = net / dev / 'statistics'
        p.mkdir(parents=True)
        (p / 'rx_crc_errors').write_text(count + '\n')
    (tmp / 'overlay').mkdir()

    bin_dir = tmp / 'bin'
    bin_dir.mkdir()
    ubus = bin_dir / 'ubus'
    ubus.write_text('#!' + sys.executable + '\n'
                    'import json, sys\n'
                    'if sys.argv[1:] == ["-t", "2", "call", "network.wireless", "status"]:\n'
                    f'    print(json.dumps({UBUS!r}))\n'
                    'else:\n'
                    '    sys.exit(1)\n')
    ubus.chmod(0o755)
    iw = bin_dir / 'iw'
    iw.write_text('#!' + sys.executable + '\n'
                  'import sys\n'
                  f'TABLE = {IW!r}\n'
                  'key = tuple(sys.argv[1:])\n'
                  'if key in TABLE:\n'
                  '    sys.stdout.write(TABLE[key])\n'
                  'else:\n'
                  '    sys.exit(1)\n')
    iw.chmod(0o755)
    df = bin_dir / 'df'
    df.write_text('#!' + sys.executable + '\n'
                  'print("Filesystem 1024-blocks Used Available Capacity Mounted on")\n'
                  'print("/dev/root 100000 40000 60000 40% /overlay")\n')
    df.chmod(0o755)
    return tmp, mod, bin_dir


def plugin_source(tmp):
    src = PLUGIN.read_text()
    mapping = {
        "'/tmp/sysinfo/model'": repr(str(tmp / 'model')),
        "'/proc/device-tree/model'": repr(str(tmp / 'dtmodel')),
        "'/proc/stat'": repr(str(tmp / 'stat')),
        "'/proc/meminfo'": repr(str(tmp / 'meminfo')),
        "'/etc/openwrt_release'": repr(str(tmp / 'openwrt_release')),
        "'/etc/os-release'": repr(str(tmp / 'osrelease')),
        "'/proc/sys/kernel/osrelease'": repr(str(tmp / 'osrelease')),
        "'/sys/class/thermal'": repr(str(tmp / 'thermal')),
        "'/sys/class/hwmon'": repr(str(tmp / 'hwmon')),
        "'/sys/class/net'": repr(str(tmp / 'net')),
        "'/overlay'": repr(str(tmp / 'overlay')),
    }
    for old, new in mapping.items():
        assert old in src, old
        src = src.replace(old, new)
    src = src.replace('return { \'cortex.hw\': methods };', 'const obj = { \'cortex.hw\': methods };')
    src += ("\nlet request = json(ARGV[1] ?? '{}'); "
            "print(sprintf('%J', obj['cortex.hw'][ARGV[0]].call(request)));\n")
    return src


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class CortexHwHardwareTest(unittest.TestCase):
    def run_plugin(self, exe, tmp, mod, bin_dir, method='hardware', empty_path=False):
        script = tmp / 'run.uc'
        script.write_text(plugin_source(tmp))
        env = dict(os.environ)
        env['PATH'] = str(bin_dir) if empty_path else str(bin_dir) + os.pathsep + env.get('PATH', '')
        result = subprocess.run(
            [str(exe), '-L', str(exe.parent / '*.so'), '-L', str(mod / '*.uc'),
             str(script), method, '{}'],
            capture_output=True, text=True, timeout=15, env=env)
        if result.returncode != 0:
            raise AssertionError(result.stderr)
        return json.loads(result.stdout)

    def test_hardware_contract_and_omissions(self):
        for exe in BINS:
            with self.subTest(binary=exe), tempfile.TemporaryDirectory() as tmp:
                base, mod, bin_dir = make_fixture(tmp)
                data = self.run_plugin(exe, base, mod, bin_dir)
                self.assertEqual(data['model'], 'EasyWRT Test Router')
                self.assertEqual(data['cpu'], 15)
                self.assertEqual(data['temperature'], 52)
                self.assertEqual(data['memoryTotal'], 102400 * 1024)
                self.assertEqual(data['memoryUsed'], (102400 - 30720) * 1024)
                self.assertEqual(data['overlayFree'], 60000 * 1024)
                self.assertEqual(data['release'], 'OpenWrt 23.05.3 r23809-test')
                self.assertEqual(data['kernel'], '6.6.73')
                self.assertEqual(data['crc'], {'lan1': 7, 'wan': 0})
                self.assertEqual(data['radios'], [
                    {'device': 'radio0', 'band': '2.4 GHz', 'channel': 6, 'width': 20,
                     'noise': -95, 'busy': 25, 'clients': 3},
                    {'device': 'radio1', 'band': '5 GHz', 'channel': 36, 'width': 80,
                     'noise': -98, 'busy': 15, 'clients': 1},
                    {'device': 'radio2', 'band': '6 GHz', 'disabled': True},
                ])
                self.assertEqual(data['mesh'], [{'device': 'mesh0', 'signal': -55}])

                # No local sources or tools: omit unavailable metrics, never fake zeros.
                empty_bin = base / 'empty-bin'
                empty_bin.mkdir()
                (base / 'stat').unlink()
                (base / 'meminfo').unlink()
                (base / 'openwrt_release').unlink()
                (base / 'osrelease').unlink()
                (base / 'model').unlink()
                for p in list((base / 'thermal').rglob('temp')) + list((base / 'hwmon').rglob('temp*_input')):
                    p.unlink()
                (base / 'net/lan1/statistics/rx_crc_errors').unlink()
                (base / 'net/wan/statistics/rx_crc_errors').unlink()
                data = self.run_plugin(exe, base, mod, empty_bin, empty_path=True)
                self.assertEqual(data, {})

    def test_capped_command_output_omits_partial_metrics(self):
        table = dict(IW)
        table[('dev', 'wlan0', 'survey', 'dump')] = (
            "Survey data from wlan0\n\tfrequency:\t\t2437 MHz [in use]\n"
            "\tnoise:\t\t-95 dBm\n\tchannel active time:\t1000 ms\n"
            "\tchannel busy time:\t250 ms\n" + "\tchannel active time:\t1000 ms\n" * 520)
        table[('dev', 'wlan0', 'station', 'dump')] = (
            "Station 02:00:00:00:00:01 (on wlan0)\n\tsignal:  \t-55 dBm\n"
            + "\tstation line\n" * 1100)
        table[('dev', 'mesh0', 'station', 'dump')] = (
            "Station 02:00:00:00:00:05 (on mesh0)\n\tsignal:  \t-60 dBm\n"
            "\tmesh plink:\tESTAB\n" + "\tstation line\n" * 1100)
        for exe in BINS:
            with self.subTest(binary=exe), tempfile.TemporaryDirectory() as tmp:
                base, mod, bin_dir = make_fixture(tmp)
                iw = bin_dir / 'iw'
                iw.write_text('#!' + sys.executable + '\n'
                              'import sys\n'
                              f'TABLE = {table!r}\n'
                              'key = tuple(sys.argv[1:])\n'
                              'if key in TABLE:\n'
                              '    sys.stdout.write(TABLE[key])\n'
                              'else:\n'
                              '    sys.exit(1)\n')
                iw.chmod(0o755)
                data = self.run_plugin(exe, base, mod, bin_dir)
                radio0 = next(r for r in data['radios'] if r['device'] == 'radio0')
                self.assertNotIn('noise', radio0)
                self.assertNotIn('busy', radio0)
                self.assertNotIn('clients', radio0)
                self.assertEqual(radio0['channel'], 6)
                radio1 = next(r for r in data['radios'] if r['device'] == 'radio1')
                self.assertEqual(radio1['clients'], 1)
                self.assertNotIn('mesh', data)

    def test_width_80_plus_80_is_omitted_and_standalone_width_is_read(self):
        table = dict(IW)
        table[('dev', 'wlan0', 'info')] = (
            "Interface wlan0\n\ttype AP\n"
            "\tchannel 6 (2437 MHz), width: 80+80 MHz, center1: 2437 MHz\n")
        table[('dev', 'wlan1', 'info')] = (
            "Interface wlan1\n\ttype AP\n\tchannel 36 (5180 MHz)\n"
            "\twidth: 160 MHz\n")
        for exe in BINS:
            with self.subTest(binary=exe), tempfile.TemporaryDirectory() as tmp:
                base, mod, bin_dir = make_fixture(tmp)
                iw = bin_dir / 'iw'
                iw.write_text('#!' + sys.executable + '\n'
                              'import sys\n'
                              f'TABLE = {table!r}\n'
                              'key = tuple(sys.argv[1:])\n'
                              'if key in TABLE:\n'
                              '    sys.stdout.write(TABLE[key])\n'
                              'else:\n'
                              '    sys.exit(1)\n')
                iw.chmod(0o755)
                data = self.run_plugin(exe, base, mod, bin_dir)
                radio0 = next(r for r in data['radios'] if r['device'] == 'radio0')
                self.assertNotIn('width', radio0)
                radio1 = next(r for r in data['radios'] if r['device'] == 'radio1')
                self.assertEqual(radio1['width'], 160)

    def test_disabled_is_explicit_and_htmode_rejects_80_plus_80(self):
        ubus = {
            'radio0': {
                'up': True, 'disabled': False,
                'config': {'band': '5g', 'channel': '36', 'htmode': 'VHT80P80'},
                'interfaces': [{'ifname': 'wlan0', 'config': {'mode': 'ap'}}],
            },
            'radio1': {
                'up': True, 'disabled': False,
                'config': {'band': '5g', 'channel': '40', 'htmode': 'HE80+80'},
                'interfaces': [{'ifname': 'wlan1', 'config': {'mode': 'ap'}}],
            },
            'radio2': {
                'up': False, 'disabled': False,
                'config': {'band': '2g', 'channel': '6', 'htmode': 'HT20'},
                'interfaces': [],
            },
            'radio3': {
                'up': False, 'disabled': True,
                'config': {'band': '2g', 'channel': '11', 'htmode': 'HT40'},
                'interfaces': [],
            },
        }
        iw = {
            ('dev', 'wlan0', 'info'): "Interface wlan0\n\ttype AP\n\tchannel 36 (5180 MHz)\n",
            ('dev', 'wlan0', 'survey', 'dump'): '',
            ('dev', 'wlan0', 'station', 'dump'): '',
            ('dev', 'wlan1', 'info'): "Interface wlan1\n\ttype AP\n\tchannel 40 (5200 MHz)\n",
            ('dev', 'wlan1', 'survey', 'dump'): '',
            ('dev', 'wlan1', 'station', 'dump'): '',
        }
        for exe in BINS:
            with self.subTest(binary=exe), tempfile.TemporaryDirectory() as tmp:
                base, mod, bin_dir = make_fixture(tmp)
                ubus_file = bin_dir / 'ubus'
                ubus_file.write_text('#!' + sys.executable + '\n'
                                     'import json, sys\n'
                                     'if sys.argv[1:] == ["-t", "2", "call", "network.wireless", "status"]:\n'
                                     f'    print(json.dumps({ubus!r}))\n'
                                     'else:\n'
                                     '    sys.exit(1)\n')
                ubus_file.chmod(0o755)
                iw_file = bin_dir / 'iw'
                iw_file.write_text('#!' + sys.executable + '\n'
                                   'import sys\n'
                                   f'TABLE = {iw!r}\n'
                                   'key = tuple(sys.argv[1:])\n'
                                   'if key in TABLE:\n'
                                   '    sys.stdout.write(TABLE[key])\n'
                                   'else:\n'
                                   '    sys.exit(1)\n')
                iw_file.chmod(0o755)
                data = self.run_plugin(exe, base, mod, bin_dir)
                radios = {r['device']: r for r in data['radios']}
                self.assertNotIn('width', radios['radio0'])
                self.assertNotIn('width', radios['radio1'])
                self.assertNotIn('disabled', radios['radio2'])
                self.assertNotIn('channel', radios['radio2'])
                self.assertNotIn('width', radios['radio2'])
                self.assertEqual(radios['radio3'], {'device': 'radio3', 'band': '2.4 GHz', 'disabled': True})

    def test_acl_grants_only_the_read_method(self):
        acl = json.loads(ACL.read_text())['luci-app-cortex']
        self.assertEqual(acl['read']['ubus']['cortex.hw'], ['offload', 'hardware'])
        self.assertNotIn('cortex.hw', acl.get('write', {}).get('ubus', {}))


if __name__ == '__main__':
    unittest.main()
