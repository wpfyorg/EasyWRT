"""Isolated host tests for cortex.regional (r25).

Runs a temporary copy of overlay/usr/share/ucode/cortex/regional.uc with
fixture conntrack/fib/if_inet6 files, a controllable clock, and classic
fixture cortex.geoip / cortex.analyticsstore modules. Uses only the local
OpenWrt 25.12 ucode build and temporary files; no router or network.
"""
import json
import pathlib
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
UCODE = ROOT / '.work/ctest25/ucode'
REGIONAL = ROOT / 'overlay/usr/share/ucode/cortex/regional.uc'


@unittest.skipUnless(UCODE.is_file() and (UCODE.parent / 'fs.so').is_file(), 'requires local .work/ctest25/ucode with fs.so')
class RegionalTest(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = pathlib.Path(self._td.name)
        (self.tmp / 'cortex').mkdir()
        self.ct = self.tmp / 'ct'
        self.fib = self.tmp / 'fib'
        self.if6 = self.tmp / 'if6'
        self.clock = self.tmp / 'clock'
        self.store = self.tmp / 'store.json'
        self.store_fail = self.tmp / 'store_fail'
        self.geo_available = self.tmp / 'geo_available'
        self.ubus = self.tmp / 'ubus.json'
        self.sysnet = self.tmp / 'sysnet'
        self.sysnet.mkdir()
        for p in (self.ct, self.fib, self.if6):
            p.write_text('')
        self.clock.write_text('1700000000')
        self.geo_available.write_text('1')
        self.ubus.write_text(json.dumps({'interface': []}))

        src = REGIONAL.read_text().replace('/etc/easywrt-activity/enabled', str(self.tmp / 'enabled')).replace('/tmp/easywrt-activity/services.json', str(self.tmp / 'services.json'))
        src = src.replace(
            "import * as fs from 'fs';",
            "import * as fs from 'fs';\n"
            f"function clock() {{ return +trim(fs.readfile('{self.clock}', 32)); }}")
        src = src.replace("'/proc/net/nf_conntrack'", repr(str(self.ct)))
        src = src.replace("'/proc/net/ip_conntrack'", repr(str(self.ct)))
        src = src.replace("'/proc/net/fib_trie'", repr(str(self.fib)))
        src = src.replace("'/proc/net/if_inet6'", repr(str(self.if6)))
        src = src.replace("'/sys/class/net'", repr(str(self.sysnet)))
        helper = (ROOT / 'overlay/usr/share/easywrt/device-apps.uc').read_text()
        (self.tmp / 'device-apps.uc').write_text(helper.replace('/tmp/easywrt-activity', str(self.tmp))
            .replace('/etc/easywrt-activity/enabled', str(self.tmp / 'enabled'))
            .replace('time()', '1700000000')
            .replace('/sbin/ip neigh show', 'echo 192.168.1.10 dev lan lladdr aa:bb:cc:dd:ee:ff REACHABLE'))
        src = src.replace('/usr/share/easywrt/device-apps.uc', str(self.tmp / 'device-apps.uc'))
        src = src.replace('time()', 'clock()')
        (self.tmp / 'regional.uc').write_text(src)

        (self.tmp / 'cortex/geoip.uc').write_text(f'''import * as fs from 'fs';
const CC = {{ '8.8.8.8': 'US', '1.1.1.1': 'AU', '9.9.9.9': 'de' }};
export function providersAvailable() {{ return true; }}
export function provider(ip) {{ return ip == '8.8.8.8' ? 'Google' : null; }}
export function lookup(ip) {{ if (match(ip, /^11\\./)) return 'US'; return CC[ip] ?? null; }}
export function available() {{ return trim(fs.readfile('{self.geo_available}', 16) ?? '1') != '0'; }}
''')
        (self.tmp / 'cortex/analyticsstore.uc').write_text(f'''import * as fs from 'fs';
const P = '{self.store}';
export function read(name) {{
  if (name != 'regions') return null;
  let t = fs.readfile(P, 1048576);
  if (!t) return null;
  try {{ return json(t); }} catch (e) {{ return null; }}
}}
export function write(name, obj) {{
  if (name != 'regions') return false;
  if (trim(fs.readfile('{self.store_fail}', 16) ?? '') == '1') return false;
  return fs.writefile(P, sprintf('%J', obj));
}}
''')
        # Never reach a real ubus socket from these host tests.
        (self.tmp / 'ubus.uc').write_text(f'''import * as fs from 'fs';
const P = '{self.ubus}';
return {{
  connect: function() {{
    return {{
      call: function(obj, method) {{
        if (obj != 'network.interface' || method != 'dump') return null;
        let t = fs.readfile(P, 1048576);
        if (!t) return {{ interface: [] }};
        try {{ return json(t); }} catch (e) {{ return null; }}
      }},
      disconnect: function() {{}}
    }};
  }}
}};
''')

    def tearDown(self):
        self._td.cleanup()

    def run_uc(self, body, timeout=10):
        script = self.tmp / 'run.uc'
        script.write_text("import * as fs from 'fs';\n"
                          "import { sample, summary, liveRoutes, flows } from 'regional';\n" + body)
        out = subprocess.check_output(
            [str(UCODE), '-L', str(UCODE.parent / '*.so'),
             '-L', str(self.tmp / '*.uc'), str(script)],
            text=True, timeout=timeout)
        return json.loads(out.strip().splitlines()[-1])

    def line(self, src, dst, b1, b2, mark: int | str | None = 0, sport=12345, dport=443, rdst=None):
        reply_dst = rdst if rdst is not None else src
        return (f"ipv4     2 tcp      6 100 ESTABLISHED src={src} dst={dst} sport={sport} dport={dport} "
                f"src={dst} dst={reply_dst} sport={dport} dport={sport} [ASSURED] "
                f"mark={mark} packets=1 bytes={b1} packets=1 bytes={b2} use=1\n")

    def test_delta_baseline_duplicate_reset_and_no_destination_persist(self):
        (self.tmp / 'enabled').write_text('adguard')
        (self.tmp / 'services.json').write_text(json.dumps({'192.168.1.10|8.8.8.8': {'app': 'YouTube', 'until': 1700000600}}))
        self.ct.write_text(self.line('192.168.1.10', '8.8.8.8', 1000, 2000, 0))
        r = self.run_uc("""
fs.writefile('__CT__', fs.readfile('__CT__'));
let a = sample();
let s1 = summary(1);
fs.writefile('__CT__', LINE2);
let b = sample();
let s2 = summary(1);
fs.writefile('__CT__', LINE3);
let c = sample();
let s3 = summary(1);
fs.writefile('__CT__', LINE4 + LINE4);
let d = sample();
let s4 = summary(1);
print(sprintf('%J', { a: a, b: b, c: c, d: d, s1: s1, s2: s2, s3: s3, s4: s4 }));
""".replace('__CT__', str(self.ct))
            .replace('LINE2', json.dumps(self.line('192.168.1.10', '8.8.8.8', 1500, 2500, 0)))
            .replace('LINE3', json.dumps(self.line('192.168.1.10', '8.8.8.8', 100, 200, 0)))
            .replace('LINE4', json.dumps(self.line('192.168.1.10', '8.8.8.8', 300, 500, 0))))
        # First observation: connection seen, no bytes inflated.
        self.assertEqual(r['s1']['regions'][0]['unknown'], 0)
        self.assertEqual(r['s1']['regions'][0]['connections'], 1)
        # Delta is (1500-1000) + (2500-2000) = 1000.
        self.assertEqual(r['s2']['regions'][0]['unknown'], 1000)
        self.assertEqual(r['s2']['regions'][0]['connections'], 1)
        # Counter reset is not negative and not added.
        self.assertEqual(r['s3']['regions'][0]['unknown'], 1000)
        # Duplicate line is one tuple; growth from 300+500 -> 300+500 is 0, then next growth counts.
        self.assertEqual(r['s4']['regions'][0]['unknown'], 1500)
        self.assertEqual(r['s4']['regions'][0]['connections'], 1)
        self.assertEqual(r['s4']['regions'][0]['providers'], {'Google': 1500})
        self.assertEqual(json.loads((self.tmp / 'bytes.json').read_text()),
                         {str(1700000000 // 3600): {'AA:BB:CC:DD:EE:FF|YouTube': 1500}})
        for days in (7, 30, 90):
            summary = self.run_uc(f"print(sprintf('%J', summary({days})));")
            self.assertEqual(summary['regions'][0]['providers'], {'Google': 1500})
            self.assertEqual(summary['regions'][0]['apps'], {'YouTube': 1500})
        stored = self.store.read_text()
        self.assertNotIn('8.8.8.8', stored)
        self.assertIn('192.168.1.10', stored)

    def test_filters_private_loopback_router_lan_local_and_reply_direction(self):
        self.fib.write_text(
            "Main:\n"
            "  |-- 192.168.1.1\n"
            "     /32 host LOCAL\n"
            "  |-- 192.168.1.10\n"
            "     /32 host LOCAL\n")
        lines = [
            self.line('192.168.1.10', '8.8.8.8', 100, 100, 0),          # router-local source, excluded
            self.line('192.168.1.11', '192.168.1.20', 100, 100, 0),     # private destination, excluded
            self.line('192.168.1.11', '127.0.0.1', 100, 100, 0),        # loopback, excluded
            self.line('8.8.8.8', '192.168.1.11', 100, 100, 0),          # inbound original public source, excluded
            self.line('192.168.1.12', '8.8.8.8', 500, 500, 0),          # eligible
        ]
        self.ct.write_text(''.join(lines))
        r = self.run_uc("""
let a = sample();
fs.writefile('__CT__', NEXT);
let b = sample();
print(sprintf('%J', { a: a, b: b, s: summary(1) }));
""".replace('__CT__', str(self.ct))
            .replace('NEXT', json.dumps(''.join([
                self.line('192.168.1.12', '8.8.8.8', 700, 900, 0),
            ]))))
        regions = r['s']['regions']
        self.assertEqual(len(regions), 1)
        self.assertEqual(regions[0]['code'], 'US')
        self.assertEqual(regions[0]['unknown'], 600)
        self.assertEqual(regions[0]['direct'], 0)
        self.assertEqual(regions[0]['vpn'], 0)
        self.assertEqual([d['device'] for d in regions[0]['devices']], ['192.168.1.12'])

    def test_regions_marks_unknown_geoip_unavailable(self):
        self.ct.write_text(
            self.line('192.168.1.10', '8.8.8.8', 100, 100, 0) +
            self.line('192.168.1.11', '1.1.1.1', 100, 100, 0x10) +
            self.line('192.168.1.12', '9.9.9.9', 100, 100, None) +
            self.line('192.168.1.13', '10.0.0.1', 100, 100, 0) +
            self.line('192.168.1.14', '203.0.113.1', 100, 100, 0))
        next_text = (
            self.line('192.168.1.10', '8.8.8.8', 200, 300, 0) +
            self.line('192.168.1.11', '1.1.1.1', 200, 300, 0x10) +
            self.line('192.168.1.12', '9.9.9.9', 200, 300, None) +
            self.line('192.168.1.14', '203.0.113.1', 200, 300, 0))
        r = self.run_uc("""
let a = sample();
fs.writefile('__CT__', NEXT);
let b = sample();
print(sprintf('%J', { a: a, b: b, s: summary(1) }));
""".replace('__CT__', str(self.ct)).replace('NEXT', json.dumps(next_text)))
        by = {x['code']: x for x in r['s']['regions']}
        self.assertEqual(by['US']['unknown'], 300)
        self.assertEqual(by['AU']['unknown'], 300)
        self.assertEqual(by['DE']['unknown'], 300)
        self.assertEqual(by['ZZ']['unknown'], 300)
        for row in by.values():
            self.assertEqual(row['direct'], 0)
            self.assertEqual(row['vpn'], 0)
        self.assertTrue(r['s']['available'])
        self.geo_available.write_text('0')
        r2 = self.run_uc("print(sprintf('%J', summary(1)));")
        self.assertFalse(r2['available'])

    def test_hourly_daily_bounds_and_truncated(self):
        now = 1700000000
        self.clock.write_text(str(now))
        hour = (now // 3600) * 3600
        day = (now // 86400) * 86400
        # Pre-seed 25 hourly and 100 daily buckets, each with one US byte.
        hourly = {}
        for i in range(25):
            hourly[str(hour - i * 3600)] = {'US': {'direct': 0, 'vpn': 0, 'unknown': 1, 'connections': 0, 'devices': {}}}
        daily = {}
        for i in range(100):
            daily[str(day - i * 86400)] = {'US': {'direct': 0, 'vpn': 0, 'unknown': 1, 'connections': 0, 'devices': {}}}
        self.store.write_text(json.dumps({'v': 1, 'since': day - 99 * 86400, 'hourly': hourly, 'daily': daily, 'trimmed': False}))
        self.ct.write_text(self.line('192.168.1.10', '8.8.8.8', 100, 100, 0))
        r = self.run_uc("""
let a = sample();
let s1 = summary(1);
let s90 = summary(90);
let s91 = summary(91);
let st = json(fs.readfile('__STORE__', 1048576));
print(sprintf('%J', { a: a, s1: s1, s90: s90, s91: s91,
  h: length(keys(st.hourly)), d: length(keys(st.daily)) }));
""".replace('__STORE__', str(self.store)))
        self.assertEqual(r['h'], 24)
        self.assertEqual(r['d'], 90)
        self.assertTrue(r['s91']['truncated'])
        self.assertTrue(r['s90']['truncated'])
        # summary(1) uses the 24 retained hourly buckets (24 * 1 byte).
        self.assertEqual(r['s1']['regions'][0]['unknown'], 24)
        # summary(90) uses the 90 retained daily buckets.
        self.assertEqual(r['s90']['regions'][0]['unknown'], 90)


    def test_tuple_and_serialized_caps_preserve_partial_record(self):
        now = 1700000000
        self.clock.write_text(str(now))
        hour = (now // 3600) * 3600
        day = (now // 86400) * 86400
        # Seed >512 KiB of old daily buckets/devices. The current partial record must survive.
        daily = {}
        for i in range(90):
            devs = {}
            for j in range(80):
                devs[f'192.168.{i}.{j}'] = {'direct': 0, 'vpn': 0, 'unknown': 1, 'connections': 0}
            daily[str(day - i * 86400)] = {
                'US': {'direct': 0, 'vpn': 0, 'unknown': 1, 'connections': 0, 'devices': devs}}
        seeded = {'v': 1, 'since': day - 89 * 86400, 'hourly': {}, 'daily': daily, 'trimmed': False}
        self.store.write_text(json.dumps(seeded))
        self.assertGreater(len(self.store.read_text()), 512 * 1024)
        self.ct.write_text(self.line('192.168.1.10', '8.8.8.8', 100, 100, 0))
        self.run_uc("let a = sample(); print(sprintf('%J', { a: a }));")
        stored = self.store.read_text()
        self.assertLessEqual(len(stored), 512 * 1024)
        st = json.loads(stored)
        self.assertTrue(st['trimmed'])
        self.assertIn(str(day), st['daily'])

        # More than 2048 eligible tuples: tracking stays bounded and still records partial data.
        self.store.unlink()
        lines = []
        for i in range(2100):
            lines.append(self.line(f'192.168.{1 + i // 250}.{1 + i % 250}',
                                   '8.8.8.8', 100, 100, 0, sport=10000 + i))
        self.ct.write_text(''.join(lines))
        r = self.run_uc("let a = sample(); let s = summary(1); print(sprintf('%J', { a: a, s: s }));")
        self.assertEqual(r['a'], True)
        self.assertLessEqual(r['s']['regions'][0]['connections'], 2048)
        self.assertLessEqual(len(self.store.read_text()), 512 * 1024)



    def test_live_routes_and_sample_verified_nat_paths_only(self):
        self.ubus.write_text(json.dumps({'interface': [
            # Physical WAN: route.source is the evidence, not the interface address.
            {'interface': 'wan', 'up': True, 'proto': 'dhcp', 'device': 'eth0', 'l3_device': 'eth0',
             'ipv4-address': [{'address': '198.51.100.10', 'mask': 24}],
             'route': [{'target': '0.0.0.0', 'mask': 0, 'source': '203.0.113.10', 'metric': 0}]},
            # WireGuard exit address.
            {'interface': 'wg0', 'up': True, 'proto': 'wireguard', 'device': 'wg0', 'l3_device': 'wg0',
             'ipv4-address': [{'address': '10.7.0.2', 'mask': 32}]},
            # USB WAN is ambiguous, even though its source address is unique.
            {'interface': 'usb', 'up': True, 'proto': 'dhcp', 'device': 'usbwan', 'l3_device': 'usbwan',
             'ipv4-address': [{'address': '192.168.42.2', 'mask': 24}],
             'route': [{'target': '0.0.0.0', 'mask': 0, 'source': '192.168.42.2'}]},
            # Same address on a WAN and a WG interface is ambiguous.
            {'interface': 'wan2', 'up': True, 'proto': 'dhcp', 'device': 'eth2', 'l3_device': 'eth2',
             'route': [{'target': '0.0.0.0', 'mask': 0, 'source': '203.0.113.20'}]},
            {'interface': 'wg1', 'up': True, 'proto': 'wireguard', 'device': 'wg1', 'l3_device': 'wg1',
             'ipv4-address': [{'address': '203.0.113.20', 'mask': 32}]},
            # Down interfaces and non-main tables are not evidence.
            {'interface': 'wan3', 'up': False, 'proto': 'dhcp', 'device': 'eth3', 'l3_device': 'eth3',
             'route': [{'target': '0.0.0.0', 'mask': 0, 'source': '203.0.113.30'}]},
            {'interface': 'wan4', 'up': True, 'proto': 'dhcp', 'device': 'eth4', 'l3_device': 'eth4',
             'route': [{'target': '0.0.0.0', 'mask': 0, 'source': '203.0.113.40', 'table': 100}]},
            # LAN and custom VPN protocols are not WAN/WG evidence.
            {'interface': 'lan', 'up': True, 'proto': 'static', 'device': 'br-lan', 'l3_device': 'br-lan',
             'route': [{'target': '0.0.0.0', 'mask': 0, 'source': '192.168.1.1'}]},
            {'interface': 'ovpn', 'up': True, 'proto': 'openvpn', 'device': 'tun0', 'l3_device': 'tun0',
             'ipv4-address': [{'address': '10.8.0.2', 'mask': 32}]},
        ]}))
        flows = ''.join([
            self.line('192.168.1.10', '8.8.8.8', 100, 100, 1, 10001, 443, '203.0.113.10'),
            self.line('192.168.1.11', '1.1.1.1', 100, 100, 0x10, 10002, 443, '10.7.0.2'),
            self.line('192.168.1.12', '9.9.9.9', 100, 100, 0, 10003, 443, '192.168.42.2'),
            self.line('192.168.1.13', '8.8.4.4', 100, 100, 0, 10004, 443, '203.0.113.20'),
            self.line('192.168.1.14', '8.8.8.8', 100, 100, 0, 10005, 443, '203.0.113.30'),
            self.line('192.168.1.15', '8.8.8.8', 100, 100, 0, 10006, 443, '203.0.113.40'),
            self.line('192.168.1.16', '8.8.8.8', 100, 100, 0, 10007, 443, '198.51.100.10'),
            self.line('192.168.1.17', '8.8.8.8', 100, 100, 0, 10008, 443, '10.8.0.2'),
            self.line('192.168.1.10', '8.8.8.8', 100, 100, 1, 10001, 443, '203.0.113.10'),
        ])
        self.ct.write_text(flows)
        r = self.run_uc("""
let a = sample();
let routes = liveRoutes();
fs.writefile('__CT__', NEXT);
let b = sample();
print(sprintf('%J', { a: a, b: b, routes: routes, s: summary(1) }));
""".replace('__CT__', str(self.ct)).replace('NEXT', json.dumps(''.join([
            self.line('192.168.1.10', '8.8.8.8', 400, 400, 1, 10001, 443, '203.0.113.10'),
            self.line('192.168.1.11', '1.1.1.1', 900, 900, 0x10, 10002, 443, '10.7.0.2'),
            self.line('192.168.1.12', '9.9.9.9', 800, 800, 0, 10003, 443, '192.168.42.2'),
            self.line('192.168.1.13', '8.8.4.4', 1000, 1000, 0, 10004, 443, '203.0.113.20'),
        ]))))
        self.assertEqual(len(r['routes']), 2)
        self.assertEqual(r['routes'][0], {
            'src': '192.168.1.10', 'dst': '8.8.8.8', 'sport': '10001', 'dport': '443',
            'protocol': 'tcp', 'route': 'Direct', 'exit': 'eth0'
        })
        self.assertEqual(r['routes'][1], {
            'src': '192.168.1.11', 'dst': '1.1.1.1', 'sport': '10002', 'dport': '443',
            'protocol': 'tcp', 'route': 'VPN', 'exit': 'wg0'
        })
        self.assertEqual(set(r['routes'][0]), {'src', 'dst', 'sport', 'dport', 'protocol', 'route', 'exit'})
        by_code = {x['code']: x for x in r['s']['regions']}
        self.assertEqual(by_code['US']['direct'], 600)
        self.assertEqual(by_code['AU']['vpn'], 1600)
        # USB (1400), overlap (1800), down, custom table and unknown NAT stay unknown.
        self.assertEqual(sum(x['unknown'] for x in r['s']['regions']), 3200)
        self.assertEqual(sum(x['direct'] for x in r['s']['regions']), 600)
        self.assertEqual(sum(x['vpn'] for x in r['s']['regions']), 1600)
        # Destination addresses and routes are never persisted.
        stored = self.store.read_text()
        for needle in ('8.8.8.8', '203.0.113.10', '10.7.0.2', 'eth0', 'wg0'):
            self.assertNotIn(needle, stored)


    def test_repeated_default_routes_on_one_interface_do_not_overlap(self):
        self.ubus.write_text(json.dumps({'interface': [
            {'interface': 'wan', 'up': True, 'proto': 'dhcp', 'device': 'eth0', 'l3_device': 'eth0',
             'ipv4-address': [{'address': '198.51.100.10', 'mask': 24}],
             'route': [
                 {'target': '0.0.0.0', 'mask': 0, 'source': '0.0.0.0/0'},
                 {'target': '0.0.0.0', 'mask': 0, 'source': '0.0.0.0/0'},
             ]},
        ]}))
        self.ct.write_text(
            self.line('192.168.1.10', '8.8.8.8', 100, 100, 0, 10001, 443, '198.51.100.10'))
        r = self.run_uc("""
let routes = liveRoutes();
let a = sample();
fs.writefile('__CT__', NEXT);
let b = sample();
print(sprintf('%J', { routes: routes, a: a, b: b, s: summary(1) }));
""".replace('__CT__', str(self.ct)).replace('NEXT', json.dumps(
            self.line('192.168.1.10', '8.8.8.8', 300, 300, 0, 10001, 443, '198.51.100.10'))))
        self.assertEqual(len(r['routes']), 1)
        self.assertEqual(r['routes'][0]['route'], 'Direct')
        self.assertEqual(r['routes'][0]['exit'], 'eth0')
        self.assertEqual(r['s']['regions'][0]['direct'], 400)
        self.assertEqual(r['s']['regions'][0]['unknown'], 0)

    def test_usb_wan_detected_from_sysfs_not_interface_names(self):
        (self.sysnet / 'eth1').symlink_to(self.tmp / 'devices/usb1/1-1/1-1:1.0/net/eth1')
        self.ubus.write_text(json.dumps({'interface': [
            {'interface': 'wan', 'up': True, 'proto': 'dhcp', 'device': 'eth1', 'l3_device': 'eth1',
             'ipv4-address': [{'address': '198.51.100.10', 'mask': 24}],
             'route': [{'target': '0.0.0.0', 'mask': 0, 'source': '0.0.0.0/0'}]},
        ]}))
        self.ct.write_text(
            self.line('192.168.1.10', '8.8.8.8', 100, 100, 0, 10001, 443, '198.51.100.10'))
        r = self.run_uc("""
let routes = liveRoutes();
let a = sample();
fs.writefile('__CT__', NEXT);
let b = sample();
print(sprintf('%J', { routes: routes, a: a, b: b, s: summary(1) }));
""".replace('__CT__', str(self.ct)).replace('NEXT', json.dumps(
            self.line('192.168.1.10', '8.8.8.8', 300, 300, 0, 10001, 443, '198.51.100.10'))))
        self.assertEqual(r['routes'], [])
        self.assertEqual(r['s']['regions'][0]['direct'], 0)
        self.assertEqual(r['s']['regions'][0]['unknown'], 400)

    def test_live_routes_ipv6_and_no_data_or_malformed_netifd(self):
        self.ubus.write_text(json.dumps({'interface': [
            {'interface': 'wan6', 'up': True, 'proto': 'dhcpv6', 'device': 'eth0', 'l3_device': 'eth0',
             'route': [{'target': '::', 'mask': 0, 'source': '2001:db8:1::10'}]},
            {'interface': 'wg6', 'up': True, 'proto': 'wireguard', 'device': 'wg0', 'l3_device': 'wg0',
             'ipv6-address': [{'address': 'fd00:7::2', 'mask': 128}]},
        ]}))
        v6line = lambda src, dst, b, sport, rdst: (
            f"ipv6     10 udp      17 100 ESTABLISHED src={src} dst={dst} sport={sport} dport=53 "
            f"src={dst} dst={rdst} sport=53 dport={sport} [ASSURED] mark=0 packets=1 bytes={b} use=1\n")
        self.ct.write_text(
            v6line('fd12:3456:0000:0000:0000:0000:0000:0010', '2001:4860:4860::8888', 100, 20001, '2001:db8:1::10') +
            v6line('fd12:3456::11', '2606:4700:4700::1111', 100, 20002, 'fd00:7::2') +
            v6line('fd12:3456::12', '2001:4860:4860::8844', 100, 20003, 'fd00:9::9'))
        r = self.run_uc("print(sprintf('%J', { routes: liveRoutes() }));")
        self.assertEqual([ (x['src'], x['route'], x['exit']) for x in r['routes'] ], [
            ('fd12:3456::10', 'Direct', 'eth0'),
            ('fd12:3456::11', 'VPN', 'wg0'),
        ])
        self.ubus.write_text('{bad json')
        r = self.run_uc("print(sprintf('%J', { routes: liveRoutes() }));")
        self.assertEqual(r['routes'], [])
        self.ubus.unlink()
        r = self.run_uc("print(sprintf('%J', { routes: liveRoutes() }));")
        self.assertEqual(r['routes'], [])

    def test_live_routes_bounded(self):
        self.ubus.write_text(json.dumps({'interface': [
            {'interface': 'wan', 'up': True, 'proto': 'dhcp', 'device': 'eth0', 'l3_device': 'eth0',
             'route': [{'target': '0.0.0.0', 'mask': 0, 'source': '203.0.113.10'}]},
        ]}))
        lines = []
        for i in range(300):
            lines.append(self.line(f'192.168.{1 + i // 250}.{1 + i % 250}', '8.8.8.8',
                                   100, 100, 0, 10000 + i, 443, '203.0.113.10'))
        self.ct.write_text(''.join(lines))
        r = self.run_uc("print(sprintf('%J', { routes: liveRoutes() }));")
        self.assertEqual(len(r['routes']), 256)
        self.assertTrue(all(x['route'] == 'Direct' for x in r['routes']))

    def test_failed_store_write_keeps_dirty_state_across_retries_and_no_stale_cache(self):
        now = 1700000000
        self.clock.write_text(str(now))
        self.ct.write_text(self.line('192.168.1.10', '8.8.8.8', 100, 100, 0))
        r = self.run_uc("""
let a = sample();
let before = fs.readfile('__STORE__', 1048576);
fs.writefile('__FAIL__', '1');
fs.writefile('__CT__', LINE2);
let b = sample();
let after1 = fs.readfile('__STORE__', 1048576);
fs.writefile('__CT__', LINE3);
let c = sample();
let after2 = fs.readfile('__STORE__', 1048576);
fs.unlink('__FAIL__');
fs.writefile('__CT__', LINE4);
let d = sample();
let s = summary(1);
fs.unlink('__STORE__');
let after_unlink = summary(1);
print(sprintf('%J', { a: a, b: b, c: c, d: d, s: s,
  before: before, after1: after1, after2: after2, after_unlink: after_unlink }));
""".replace('__STORE__', str(self.store))
            .replace('__FAIL__', str(self.store_fail))
            .replace('__CT__', str(self.ct))
            .replace('LINE2', json.dumps(self.line('192.168.1.10', '8.8.8.8', 300, 300, 0)))
            .replace('LINE3', json.dumps(self.line('192.168.1.10', '8.8.8.8', 600, 600, 0)))
            .replace('LINE4', json.dumps(self.line('192.168.1.10', '8.8.8.8', 1000, 1000, 0))))
        self.assertTrue(r['a'])
        self.assertFalse(r['b'])
        self.assertFalse(r['c'])
        self.assertTrue(r['d'])
        # Failed writes leave the last complete file untouched.
        self.assertEqual(r['before'], r['after1'])
        self.assertEqual(r['before'], r['after2'])
        before = json.loads(r['before'])
        self.assertEqual(before['hourly'][str((now // 3600) * 3600)]['US']['connections'], 1)
        # Deltas from both failed samples are kept and retried.
        row = r['s']['regions'][0]
        self.assertEqual(row['unknown'], 1800)
        self.assertEqual(row['connections'], 1)
        # A removed state file is not served from a process cache.
        self.assertEqual(r['after_unlink']['regions'], [])

    def test_icmp_and_icmpv6_tuple_identity_uses_original_type_code_id(self):
        def icmp4(src, dst, typ, code, iid, b, rtyp=0, rcode=0, rid=None):
            reply_id = iid if rid is None else rid
            return (f"ipv4     2 icmp     1 29 src={src} dst={dst} type={typ} code={code} id={iid} "
                    f"src={dst} dst={src} type={rtyp} code={rcode} id={reply_id} "
                    f"mark=0 packets=1 bytes={b} use=1\n")

        def icmp6(src, dst, typ, code, iid, b, rid=None):
            reply_id = iid if rid is None else rid
            return (f"ipv6     10 icmpv6   58 120 src={src} dst={dst} type={typ} code={code} id={iid} "
                    f"src={dst} dst={src} type=129 code=0 id={reply_id} "
                    f"mark=0 packets=1 bytes={b} use=1\n")

        initial = ''.join([
            icmp4('192.168.1.10', '8.8.8.8', 8, 0, 1111, 100),
            icmp4('192.168.1.10', '8.8.8.8', 8, 0, 2222, 100),
            icmp4('192.168.1.10', '8.8.8.8', 13, 0, 1111, 100),
            icmp4('192.168.1.10', '8.8.8.8', 8, 1, 1111, 100),
            icmp4('192.168.1.10', '8.8.8.8', 8, 0, 1111, 100, rid=9999),
            icmp6('fd12:3456::10', '2001:4860:4860::8888', 128, 0, 7, 100),
            icmp6('fd12:3456::10', '2001:4860:4860::8888', 128, 0, 8, 100),
        ])
        grown = ''.join([
            icmp4('192.168.1.10', '8.8.8.8', 8, 0, 1111, 200),
            icmp4('192.168.1.10', '8.8.8.8', 8, 0, 2222, 200),
            icmp4('192.168.1.10', '8.8.8.8', 13, 0, 1111, 200),
            icmp4('192.168.1.10', '8.8.8.8', 8, 1, 1111, 200),
            icmp4('192.168.1.10', '8.8.8.8', 8, 0, 1111, 200, rid=9999),
            icmp6('fd12:3456::10', '2001:4860:4860::8888', 128, 0, 7, 200),
            icmp6('fd12:3456::10', '2001:4860:4860::8888', 128, 0, 8, 200),
        ])
        self.ct.write_text(initial)
        r = self.run_uc("""
let a = sample();
let s1 = summary(1);
fs.writefile('__CT__', NEXT);
let b = sample();
let s2 = summary(1);
print(sprintf('%J', { a: a, b: b, s1: s1, s2: s2 }));
""".replace('__CT__', str(self.ct)).replace('NEXT', json.dumps(grown)))
        self.assertTrue(r['a'])
        self.assertTrue(r['b'])
        by1 = {x['code']: x for x in r['s1']['regions']}
        self.assertEqual(by1['US']['connections'], 4)
        self.assertEqual(by1['ZZ']['connections'], 2)
        self.assertEqual(sum(x['connections'] for x in r['s1']['regions']), 6)
        self.assertEqual(sum(x['unknown'] for x in r['s2']['regions']), 600)

    def test_gre_tuple_identity_uses_original_srckey_and_dstkey(self):
        def gre(src, dst, skey, dkey, b, rskey=None, rdkey=None):
            rskey = dkey if rskey is None else rskey
            rdkey = skey if rdkey is None else rdkey
            return (f"ipv4     2 gre      47 0 src={src} dst={dst} srckey={skey} dstkey={dkey} "
                    f"src={dst} dst={src} srckey={rskey} dstkey={rdkey} "
                    f"mark=0 packets=1 bytes={b} use=1\n")

        initial = ''.join([
            gre('192.168.1.20', '1.1.1.1', '0x111', '0x222', 100),
            gre('192.168.1.20', '1.1.1.1', '0x333', '0x222', 100),
            gre('192.168.1.20', '1.1.1.1', '0x111', '0x444', 100),
            gre('192.168.1.20', '1.1.1.1', '0x111', '0x222', 100, '0x999', '0x888'),
        ])
        grown = ''.join([
            gre('192.168.1.20', '1.1.1.1', '0x111', '0x222', 200),
            gre('192.168.1.20', '1.1.1.1', '0x333', '0x222', 200),
            gre('192.168.1.20', '1.1.1.1', '0x111', '0x444', 200),
            gre('192.168.1.20', '1.1.1.1', '0x111', '0x222', 200, '0x999', '0x888'),
        ])
        self.ct.write_text(initial)
        r = self.run_uc("""
let a = sample();
let s1 = summary(1);
fs.writefile('__CT__', NEXT);
let b = sample();
let s2 = summary(1);
print(sprintf('%J', { a: a, b: b, s1: s1, s2: s2 }));
""".replace('__CT__', str(self.ct)).replace('NEXT', json.dumps(grown)))
        self.assertTrue(r['a'])
        self.assertTrue(r['b'])
        row = r['s1']['regions'][0]
        self.assertEqual(row['connections'], 3)
        self.assertEqual(sum(x['unknown'] for x in r['s2']['regions']), 300)

    def test_parse_line_matches_old_parser_on_edge_cases(self):
        src = (self.tmp / 'regional.uc').read_text()
        src = src.replace('export function sample() {',
                          'export function parseLineTest(line) { return parseLine(line); }\n\nexport function sample() {', 1)
        (self.tmp / 'regional.uc').write_text(src)
        script = self.tmp / 'parse.uc'
        script.write_text("import * as fs from 'fs';\n"
                          "import { parseLineTest } from 'regional';\n"
                          "function num(v) { let n = +v; if (n != n || n < 0 || n > 1000000000000000) { if (n != n || n < 0) return 0; n = 1000000000000000; } return int(n); }\n"
                          "function addNum(a, b) { let n = num(a) + num(b); return n > 1000000000000000 ? 1000000000000000 : int(n); }\n"
                          "function parseLineOld(line) {\n\tlet toks = split(trim(line), /\\s+/);\n\tif (length(toks) < 5) return null;\n\tlet proto = toks[2];\n\tlet p = lc(proto || '');\n\tlet icmp = match(p, /^(icmp|icmpv6|ipv6-icmp)$/);\n\tlet gre = p == 'gre';\n\tlet src = null, dst = null, rdst = null, sport = null, dport = null, zone = null;\n\tlet itype = null, icode = null, iid = null, srckey = null, dstkey = null;\n\tlet ns = 0, nd = 0, nsp = 0, ndp = 0;\n\tlet bytes = 0, packets = 0;\n\tfor (let t in toks) {\n\t\tif (substr(t, 0, 4) == 'src=') {\n\t\t\tns++;\n\t\t\tif (ns == 1) src = substr(t, 4);\n\t\t}\n\t\telse if (substr(t, 0, 4) == 'dst=') {\n\t\t\tnd++;\n\t\t\tif (nd == 1) dst = substr(t, 4);\n\t\t\telse if (nd == 2) rdst = substr(t, 4);\n\t\t}\n\t\telse if (substr(t, 0, 6) == 'sport=') {\n\t\t\tnsp++;\n\t\t\tif (nsp == 1) sport = substr(t, 6);\n\t\t}\n\t\telse if (substr(t, 0, 6) == 'dport=') {\n\t\t\tndp++;\n\t\t\tif (ndp == 1) dport = substr(t, 6);\n\t\t}\n\t\telse if (icmp && ns <= 1 && substr(t, 0, 5) == 'type=') {\n\t\t\tif (itype == null) itype = substr(t, 5);\n\t\t}\n\t\telse if (icmp && ns <= 1 && substr(t, 0, 5) == 'code=') {\n\t\t\tif (icode == null) icode = substr(t, 5);\n\t\t}\n\t\telse if (icmp && ns <= 1 && substr(t, 0, 3) == 'id=') {\n\t\t\tif (iid == null) iid = substr(t, 3);\n\t\t}\n\t\telse if (gre && ns <= 1 && substr(t, 0, 7) == 'srckey=') {\n\t\t\tif (srckey == null) srckey = substr(t, 7);\n\t\t}\n\t\telse if (gre && ns <= 1 && substr(t, 0, 7) == 'dstkey=') {\n\t\t\tif (dstkey == null) dstkey = substr(t, 7);\n\t\t}\n\t\telse if (substr(t, 0, 5) == 'zone=') {\n\t\t\tzone = substr(t, 5);\n\t\t}\n\t\telse if (substr(t, 0, 6) == 'bytes=') {\n\t\t\tlet n = +substr(t, 6);\n\t\t\tif (n == n && n >= 0) bytes = addNum(bytes, n);\n\t\t}\n\t\telse if (substr(t, 0, 8) == 'packets=') {\n\t\t\tlet n = +substr(t, 8);\n\t\t\tif (n == n && n >= 0) packets = addNum(packets, n);\n\t\t}\n\t}\n\tif (!src || !dst) return null;\n\tif (index(src, ':') >= 0 || index(dst, ':') >= 0) {\n\t\tlet a = iptoarr(src), b = iptoarr(dst);\n\t\tif (!a || !b) return null;\n\t\tsrc = arrtoip(a);\n\t\tdst = arrtoip(b);\n\t}\n\treturn {\n\t\tproto: proto || '', src: src, dst: dst, rdst: rdst || '',\n\t\tsport: sport || '', dport: dport || '',\n\t\titype: itype == null ? '' : itype,\n\t\ticode: icode == null ? '' : icode,\n\t\tiid: iid == null ? '' : iid,\n\t\tsrckey: srckey == null ? '' : srckey,\n\t\tdstkey: dstkey == null ? '' : dstkey,\n\t\tzone: zone || '', bytes: num(bytes), packets: num(packets)\n\t};\n}" + "\n"
                          "let lines = " + '["ipv4     2 tcp      6 100 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 sport=12345 dport=443 src=8.8.8.8 dst=192.168.1.10 sport=443 dport=12345 [ASSURED] mark=0 packets=1 bytes=1500 packets=1 bytes=1500 use=1", "ipv6     2 udp      17 100 ESTABLISHED src=2001:db8::1 dst=2001:db8::2 sport=123 dport=53 src=2001:db8::2 dst=2001:db8::1 sport=53 dport=123 [UNREPLIED] mark=0 packets=1 bytes=100 packets=1 bytes=100 use=1", "ipv4     2 icmp     1 29 src=192.168.1.10 dst=8.8.8.8 type=8 code=0 id=1234 mark=0 packets=1 bytes=64 packets=1 bytes=64 use=1", "ipv4     2 tcp      6 431999 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 sport=12345 dport=443 src=8.8.8.8 dst=192.168.1.10 sport=443 dport=12345 [ASSURED] mark=0 use=1", "ipv4     2 tcp      6 431999 ESTABLISHED src=192.168.1.10 dst=8.8.8.8 sport=12345 dport=443 src=8.8.8.8 dst=192.168.1.10 sport=443 dport=12345 [UNREPLIED] mark=0 use=1", "ipv4 2 udp 17 30 src=192.168.1.10 dst=1.1.1.1 sport=5353 dport=53 src=1.1.1.1 dst=192.168.1.10 sport=53 dport=5353 mark=0 use=1", "ipv4 2 icmp 1 29 src=192.168.1.10 dst=8.8.8.8 type=8 code=0 id=1234 src=8.8.8.8 dst=192.168.1.10 type=0 code=0 id=1234 mark=0 use=1", "ipv4 2 icmp 1 29 src=192.168.1.10 dst=8.8.8.8 type=8 code=0 id=1234 mark=0 use=1", "ipv6 2 icmpv6 58 100 src=fe80::1 dst=ff02::1 type=135 code=0 id=1 src=fe80::2 dst=ff02::1 type=136 code=0 id=2 use=1", "ipv6 2 ipv6-icmp 58 100 src=fe80::1 dst=ff02::1 type=135 code=0 id=1 use=1", "ipv4 2 gre 47 100 src=192.168.1.10 dst=8.8.8.8 srckey=1 dstkey=2 src=8.8.8.8 dst=192.168.1.10 srckey=2 dstkey=1 mark=0 use=1", "ipv4 2 tcp 6 100 src=192.168.1.10 dst=8.8.8.8 sport=1 dport=2 zone=wan bytes=100 src=8.8.8.8 dst=192.168.1.10 sport=2 dport=1 zone=lan bytes=200 mark=0 use=1", "ipv6     2 tcp      6 100 ESTABLISHED src=2001:0db8:0000:0000:0000:0000:0000:0001 dst=2001:db8::2 sport=123 dport=443 src=2001:db8::2 dst=2001:0db8::1 sport=443 dport=123 [ASSURED] mark=0 use=1", "ipv6 2 tcp 6 100 src=fe80::1 dst=::1 sport=1 dport=2 src=::1 dst=fe80::1 sport=2 dport=1 mark=0 use=1", "ipv6 2 tcp 6 100 src=::ffff:192.168.1.10 dst=::ffff:8.8.8.8 sport=1 dport=2 src=::ffff:8.8.8.8 dst=::ffff:192.168.1.10 sport=2 dport=1 use=1", "ipv4 2 tcp 6 100 src=192.168.1.10 dst=2001:db8::1 sport=1 dport=2 src=2001:db8::1 dst=192.168.1.10 sport=2 dport=1 use=1", "ipv4 2 tcp 6 100 src=192.168.1.10 dst=bad:ipv6 sport=1 dport=2 use=1", "ipv4 2 tcp 6 100 src=bad:ipv6 dst=8.8.8.8 sport=1 dport=2 use=1", "ipv4 2 tcp 6 100 src=192.168.1.10 dst=8.8.8.8 sport=1 dport=2 bytes=10 bytes=20 bytes=30 zone=a zone=b use=1", "ipv4 2 tcp 6 100 src=192.168.1.10 dst=8.8.8.8 sport=1 dport=2 bytes=abc bytes=-5 bytes=20 use=1", "ipv4 2 tcp 6 100 src=192.168.1.10 dst=8.8.8.8 sport=1 dport=2 mark=0 extra=1 zone=wan use=1", "ipv4 2 tcp 6 100 src=192.168.1.10 dst=8.8.8.8 sport=1 dport=2 src=8.8.8.8 dst=192.168.1.10 sport=2 dport=1", "ipv4\\t2\\ttcp\\t6\\t100\\tsrc=192.168.1.10\\tdst=8.8.8.8\\tsport=1\\tdport=2\\tuse=1", "ipv4  2  tcp  6  100  src=192.168.1.10  dst=8.8.8.8  sport=1  dport=2  use=1", "   ipv4 2 tcp 6 100 src=192.168.1.10 dst=8.8.8.8 sport=1 dport=2 use=1   ", "ipv4 2 tcp 6 src=192.168.1.10 dst=8.8.8.8 use=1", "ipv4 2 tcp 6 100 src=192.168.1.10", "ipv4 2 tcp 6 100 src= dst=8.8.8.8 use=1", "ipv4 2 tcp 6 100 src=192.168.1.10 dst= use=1", "ipv4 2 tcp 6 100 dst=8.8.8.8 src=192.168.1.10 use=1", "ipv4 2 tcp 6 100 src=192.168.1.10 dst=8.8.8.8", "ipv4 2 icmp 1 100 src=192.168.1.10 dst=8.8.8.8 type=8 code=0 id=1 src=1.2.3.4 type=0 code=0 id=2 use=1", "ipv4 2 icmp 1 100 type=8 code=0 id=1 src=192.168.1.10 dst=8.8.8.8 src=1.2.3.4 type=0 use=1", "ipv4 2 icmp 1 100 src=192.168.1.10 dst=8.8.8.8 src=1.2.3.4 type=8 code=0 id=1 use=1", "ipv4 2 gre 47 100 src=192.168.1.10 dst=8.8.8.8 srckey=1 src=1.2.3.4 srckey=2 dstkey=3 use=1", "src=a dst=b tcp 6 x", "a b src=x dst=y z", "a b tcp 6 src=1.2.3.4 dst=8.8.8.8", "a b tcp 6 x src=1.2.3.4 dst=8.8.8.8", "", "   ", "ipv4 2 tcp", "ipv4 2 tcp 6", "ipv4 2 tcp 6 100 src=192.168.1.10 dst=8.8.8.8 sport=1 dport=2 bytes= use=1", "ipv4 2 tcp 6 100 src=192.168.1.10 dst=8.8.8.8 sport=1 dport=2 bytes=10\\u000buse=1", "ipv4 2 tcp 6 100 src=192.168.1.10 dst=8.8.8.8 sport=1 dport=2 use=1\\r", "IPV4 2 TCP 6 100 src=192.168.1.10 dst=8.8.8.8 sport=1 dport=2 use=1", "ipv4 2 udp 6 100 ESTABLISHED src=192.168.1.10 dst=93.0.0.0 zone=wan src=93.0.0.0 dst=192.168.1.10 sport=443 dport=32768 [ASSURED] mark=0 bytes=1000 use=1", "ipv4 2 tcp 6 101 ESTABLISHED src=192.168.2.11 dst=93.1.7.13 sport=32769 dport=443 src=93.1.7.13 dst=192.168.2.11 sport=443 dport=32769 [UNREPLIED] mark=0 bytes=1007 use=1", "ipv4 2 tcp 6 102 ESTABLISHED src=192.168.3.12 dst=93.2.14.26 sport=32770 dport=443 src=93.2.14.26 dst=192.168.3.12 sport=443 dport=32770 [ASSURED] mark=0 bytes=1014 use=1", "ipv4 2 udp 6 103 ESTABLISHED src=192.168.4.13 dst=93.3.21.39 sport=32771 dport=53 src=93.3.21.39 dst=192.168.4.13 sport=443 dport=32771 [UNREPLIED] mark=0 bytes=1021 use=1", "ipv4 2 tcp 6 104 ESTABLISHED src=192.168.5.14 dst=93.4.28.52 sport=32772 dport=443 src=93.4.28.52 dst=192.168.5.14 sport=443 dport=32772 [ASSURED] mark=0 bytes=1028 use=1", "ipv4 2 tcp 6 105 ESTABLISHED src=192.168.6.15 dst=93.5.35.65 sport=32773 dport=443 zone=wan src=93.5.35.65 dst=192.168.6.15 sport=443 dport=32773 [UNREPLIED] mark=0 bytes=1035 use=1", "ipv4 2 udp 6 106 ESTABLISHED src=192.168.7.16 dst=93.6.42.78 sport=32774 dport=53 src=93.6.42.78 dst=192.168.7.16 sport=443 dport=32774 [ASSURED] mark=0 bytes=1042 use=1", "ipv4 2 tcp 6 107 ESTABLISHED src=192.168.8.17 dst=93.7.49.91 dport=443 src=93.7.49.91 dst=192.168.8.17 sport=443 dport=32775 [UNREPLIED] mark=0 bytes=1049 use=1", "ipv4 2 tcp 6 108 ESTABLISHED src=192.168.9.18 dst=93.8.56.104 sport=32776 dport=443 src=93.8.56.104 dst=192.168.9.18 sport=443 dport=32776 [ASSURED] mark=0 bytes=1056 use=1", "ipv4 2 udp 6 109 ESTABLISHED src=192.168.10.19 dst=93.9.63.117 sport=32777 dport=53 src=93.9.63.117 dst=192.168.10.19 sport=443 dport=32777 [UNREPLIED] mark=0 bytes=1063 use=1", "ipv4 2 tcp 6 110 ESTABLISHED src=192.168.11.20 dst=93.10.70.130 sport=32778 dport=443 zone=wan src=93.10.70.130 dst=192.168.11.20 sport=443 dport=32778 [ASSURED] mark=0 bytes=1070 use=1", "ipv4 2 tcp 6 111 ESTABLISHED src=192.168.12.21 dst=93.11.77.143 sport=32779 src=93.11.77.143 dst=192.168.12.21 sport=443 dport=32779 [UNREPLIED] mark=0 bytes=1077 use=1", "ipv4 2 udp 6 112 ESTABLISHED src=192.168.13.22 dst=93.12.84.156 sport=32780 dport=53 src=93.12.84.156 dst=192.168.13.22 sport=443 dport=32780 [ASSURED] mark=0 bytes=1084 use=1", "ipv4 2 tcp 6 113 ESTABLISHED src=192.168.14.23 dst=93.13.91.169 sport=32781 dport=443 src=93.13.91.169 dst=192.168.14.23 sport=443 dport=32781 [UNREPLIED] mark=0 bytes=1091 use=1", "ipv4 2 tcp 6 114 ESTABLISHED src=192.168.15.24 dst=93.14.98.182 dport=443 src=93.14.98.182 dst=192.168.15.24 sport=443 dport=32782 [ASSURED] mark=0 bytes=1098 use=1", "ipv4 2 udp 6 115 ESTABLISHED src=192.168.16.25 dst=93.15.105.195 sport=32783 dport=53 zone=wan src=93.15.105.195 dst=192.168.16.25 sport=443 dport=32783 [UNREPLIED] mark=0 bytes=1105 use=1", "ipv4 2 tcp 6 116 ESTABLISHED src=192.168.17.26 dst=93.16.112.208 sport=32784 dport=443 src=93.16.112.208 dst=192.168.17.26 sport=443 dport=32784 [ASSURED] mark=0 bytes=1112 use=1", "ipv4 2 tcp 6 117 ESTABLISHED src=192.168.18.27 dst=93.17.119.221 sport=32785 dport=443 src=93.17.119.221 dst=192.168.18.27 sport=443 dport=32785 [UNREPLIED] mark=0 bytes=1119 use=1", "ipv4 2 udp 6 118 ESTABLISHED src=192.168.19.28 dst=93.18.126.234 sport=32786 dport=53 src=93.18.126.234 dst=192.168.19.28 sport=443 dport=32786 [ASSURED] mark=0 bytes=1126 use=1", "ipv4 2 tcp 6 119 ESTABLISHED src=192.168.20.29 dst=93.19.133.247 sport=32787 dport=443 src=93.19.133.247 dst=192.168.20.29 sport=443 dport=32787 [UNREPLIED] mark=0 bytes=1133 use=1", "ipv4 2 tcp 6 120 ESTABLISHED src=192.168.21.30 dst=93.20.140.10 sport=32788 dport=443 zone=wan src=93.20.140.10 dst=192.168.21.30 sport=443 dport=32788 [ASSURED] mark=0 bytes=1140 use=1", "ipv4 2 udp 6 121 ESTABLISHED src=192.168.22.31 dst=93.21.147.23 dport=53 src=93.21.147.23 dst=192.168.22.31 sport=443 dport=32789 [UNREPLIED] mark=0 bytes=1147 use=1", "ipv4 2 tcp 6 122 ESTABLISHED src=192.168.23.32 dst=93.22.154.36 sport=32790 src=93.22.154.36 dst=192.168.23.32 sport=443 dport=32790 [ASSURED] mark=0 bytes=1154 use=1", "ipv4 2 tcp 6 123 ESTABLISHED src=192.168.24.33 dst=93.23.161.49 sport=32791 dport=443 src=93.23.161.49 dst=192.168.24.33 sport=443 dport=32791 [UNREPLIED] mark=0 bytes=1161 use=1", "ipv4 2 udp 6 124 ESTABLISHED src=192.168.25.34 dst=93.24.168.62 sport=32792 dport=53 src=93.24.168.62 dst=192.168.25.34 sport=443 dport=32792 [ASSURED] mark=0 bytes=1168 use=1", "ipv4 2 tcp 6 125 ESTABLISHED src=192.168.26.35 dst=93.25.175.75 sport=32793 dport=443 zone=wan src=93.25.175.75 dst=192.168.26.35 sport=443 dport=32793 [UNREPLIED] mark=0 bytes=1175 use=1", "ipv4 2 tcp 6 126 ESTABLISHED src=192.168.27.36 dst=93.26.182.88 sport=32794 dport=443 src=93.26.182.88 dst=192.168.27.36 sport=443 dport=32794 [ASSURED] mark=0 bytes=1182 use=1", "ipv4 2 udp 6 127 ESTABLISHED src=192.168.28.37 dst=93.27.189.101 sport=32795 dport=53 src=93.27.189.101 dst=192.168.28.37 sport=443 dport=32795 [UNREPLIED] mark=0 bytes=1189 use=1", "ipv4 2 tcp 6 128 ESTABLISHED src=192.168.29.38 dst=93.28.196.114 dport=443 src=93.28.196.114 dst=192.168.29.38 sport=443 dport=32796 [ASSURED] mark=0 bytes=1196 use=1", "ipv4 2 tcp 6 129 ESTABLISHED src=192.168.30.39 dst=93.29.203.127 sport=32797 dport=443 src=93.29.203.127 dst=192.168.30.39 sport=443 dport=32797 [UNREPLIED] mark=0 bytes=1203 use=1", "ipv4 2 udp 6 130 ESTABLISHED src=192.168.31.40 dst=93.30.210.140 sport=32798 dport=53 zone=wan src=93.30.210.140 dst=192.168.31.40 sport=443 dport=32798 [ASSURED] mark=0 bytes=1210 use=1", "ipv4 2 tcp 6 131 ESTABLISHED src=192.168.32.41 dst=93.31.217.153 sport=32799 dport=443 src=93.31.217.153 dst=192.168.32.41 sport=443 dport=32799 [UNREPLIED] mark=0 bytes=1217 use=1", "ipv4 2 tcp 6 132 ESTABLISHED src=192.168.33.42 dst=93.32.224.166 sport=32800 dport=443 src=93.32.224.166 dst=192.168.33.42 sport=443 dport=32800 [ASSURED] mark=0 bytes=1224 use=1", "ipv4 2 udp 6 133 ESTABLISHED src=192.168.34.43 dst=93.33.231.179 sport=32801 src=93.33.231.179 dst=192.168.34.43 sport=443 dport=32801 [UNREPLIED] mark=0 bytes=1231 use=1", "ipv4 2 tcp 6 134 ESTABLISHED src=192.168.35.44 dst=93.34.238.192 sport=32802 dport=443 src=93.34.238.192 dst=192.168.35.44 sport=443 dport=32802 [ASSURED] mark=0 bytes=1238 use=1", "ipv4 2 tcp 6 135 ESTABLISHED src=192.168.36.45 dst=93.35.245.205 dport=443 zone=wan src=93.35.245.205 dst=192.168.36.45 sport=443 dport=32803 [UNREPLIED] mark=0 bytes=1245 use=1", "ipv4 2 udp 6 136 ESTABLISHED src=192.168.37.46 dst=93.36.2.218 sport=32804 dport=53 src=93.36.2.218 dst=192.168.37.46 sport=443 dport=32804 [ASSURED] mark=0 bytes=1252 use=1", "ipv4 2 tcp 6 137 ESTABLISHED src=192.168.38.47 dst=93.37.9.231 sport=32805 dport=443 src=93.37.9.231 dst=192.168.38.47 sport=443 dport=32805 [UNREPLIED] mark=0 bytes=1259 use=1", "ipv4 2 tcp 6 138 ESTABLISHED src=192.168.39.48 dst=93.38.16.244 sport=32806 dport=443 src=93.38.16.244 dst=192.168.39.48 sport=443 dport=32806 [ASSURED] mark=0 bytes=1266 use=1", "ipv4 2 udp 6 139 ESTABLISHED src=192.168.40.49 dst=93.39.23.7 sport=32807 dport=53 src=93.39.23.7 dst=192.168.40.49 sport=443 dport=32807 [UNREPLIED] mark=0 bytes=1273 use=1", "ipv4 2 tcp 6 140 ESTABLISHED src=192.168.41.50 dst=93.40.30.20 sport=32808 dport=443 zone=wan src=93.40.30.20 dst=192.168.41.50 sport=443 dport=32808 [ASSURED] mark=0 bytes=1280 use=1", "ipv4 2 tcp 6 141 ESTABLISHED src=192.168.42.51 dst=93.41.37.33 sport=32809 dport=443 src=93.41.37.33 dst=192.168.42.51 sport=443 dport=32809 [UNREPLIED] mark=0 bytes=1287 use=1", "ipv4 2 udp 6 142 ESTABLISHED src=192.168.43.52 dst=93.42.44.46 dport=53 src=93.42.44.46 dst=192.168.43.52 sport=443 dport=32810 [ASSURED] mark=0 bytes=1294 use=1", "ipv4 2 tcp 6 143 ESTABLISHED src=192.168.44.53 dst=93.43.51.59 sport=32811 dport=443 src=93.43.51.59 dst=192.168.44.53 sport=443 dport=32811 [UNREPLIED] mark=0 bytes=1301 use=1", "ipv4 2 tcp 6 144 ESTABLISHED src=192.168.45.54 dst=93.44.58.72 sport=32812 src=93.44.58.72 dst=192.168.45.54 sport=443 dport=32812 [ASSURED] mark=0 bytes=1308 use=1", "ipv4 2 udp 6 145 ESTABLISHED src=192.168.46.55 dst=93.45.65.85 sport=32813 dport=53 zone=wan src=93.45.65.85 dst=192.168.46.55 sport=443 dport=32813 [UNREPLIED] mark=0 bytes=1315 use=1", "ipv4 2 tcp 6 146 ESTABLISHED src=192.168.47.56 dst=93.46.72.98 sport=32814 dport=443 src=93.46.72.98 dst=192.168.47.56 sport=443 dport=32814 [ASSURED] mark=0 bytes=1322 use=1", "ipv4 2 tcp 6 147 ESTABLISHED src=192.168.48.57 dst=93.47.79.111 sport=32815 dport=443 src=93.47.79.111 dst=192.168.48.57 sport=443 dport=32815 [UNREPLIED] mark=0 bytes=1329 use=1", "ipv4 2 udp 6 148 ESTABLISHED src=192.168.49.58 dst=93.48.86.124 sport=32816 dport=53 src=93.48.86.124 dst=192.168.49.58 sport=443 dport=32816 [ASSURED] mark=0 bytes=1336 use=1", "ipv4 2 tcp 6 149 ESTABLISHED src=192.168.50.59 dst=93.49.93.137 dport=443 src=93.49.93.137 dst=192.168.50.59 sport=443 dport=32817 [UNREPLIED] mark=0 bytes=1343 use=1", "ipv4 2 tcp 6 150 ESTABLISHED src=192.168.51.60 dst=93.50.100.150 sport=32818 dport=443 zone=wan src=93.50.100.150 dst=192.168.51.60 sport=443 dport=32818 [ASSURED] mark=0 bytes=1350 use=1", "ipv4 2 udp 6 151 ESTABLISHED src=192.168.52.61 dst=93.51.107.163 sport=32819 dport=53 src=93.51.107.163 dst=192.168.52.61 sport=443 dport=32819 [UNREPLIED] mark=0 bytes=1357 use=1", "ipv4 2 tcp 6 152 ESTABLISHED src=192.168.53.62 dst=93.52.114.176 sport=32820 dport=443 src=93.52.114.176 dst=192.168.53.62 sport=443 dport=32820 [ASSURED] mark=0 bytes=1364 use=1", "ipv4 2 tcp 6 153 ESTABLISHED src=192.168.54.63 dst=93.53.121.189 sport=32821 dport=443 src=93.53.121.189 dst=192.168.54.63 sport=443 dport=32821 [UNREPLIED] mark=0 bytes=1371 use=1", "ipv4 2 udp 6 154 ESTABLISHED src=192.168.55.64 dst=93.54.128.202 sport=32822 dport=53 src=93.54.128.202 dst=192.168.55.64 sport=443 dport=32822 [ASSURED] mark=0 bytes=1378 use=1", "ipv4 2 tcp 6 155 ESTABLISHED src=192.168.56.65 dst=93.55.135.215 sport=32823 zone=wan src=93.55.135.215 dst=192.168.56.65 sport=443 dport=32823 [UNREPLIED] mark=0 bytes=1385 use=1", "ipv4 2 tcp 6 156 ESTABLISHED src=192.168.57.66 dst=93.56.142.228 dport=443 src=93.56.142.228 dst=192.168.57.66 sport=443 dport=32824 [ASSURED] mark=0 bytes=1392 use=1", "ipv4 2 udp 6 157 ESTABLISHED src=192.168.58.67 dst=93.57.149.241 sport=32825 dport=53 src=93.57.149.241 dst=192.168.58.67 sport=443 dport=32825 [UNREPLIED] mark=0 bytes=1399 use=1", "ipv4 2 tcp 6 158 ESTABLISHED src=192.168.59.68 dst=93.58.156.4 sport=32826 dport=443 src=93.58.156.4 dst=192.168.59.68 sport=443 dport=32826 [ASSURED] mark=0 bytes=1406 use=1", "ipv4 2 tcp 6 159 ESTABLISHED src=192.168.60.69 dst=93.59.163.17 sport=32827 dport=443 src=93.59.163.17 dst=192.168.60.69 sport=443 dport=32827 [UNREPLIED] mark=0 bytes=1413 use=1"]' + ";\n"
                          "let diffs = 0, checked = 0;\n"
                          "for (let l in lines) {\n"
                          "  let a = sprintf('%J', parseLineOld(l));\n"
                          "  let b = sprintf('%J', parseLineTest(l));\n"
                          "  checked++;\n"
                          "  if (a != b) { diffs++; print('DIFF ', sprintf('%J', l), '\\n old=', a, '\\n new=', b, '\\n'); }\n"
                          "}\n"
                          "print(sprintf('%J', { diffs: diffs, checked: checked }));\n")
        out = subprocess.check_output(
            [str(UCODE), '-L', str(UCODE.parent / '*.so'),
             '-L', str(self.tmp / '*.uc'), str(script)],
            text=True, timeout=10)
        result = json.loads(out.strip().splitlines()[-1])
        self.assertEqual(result['diffs'], 0, out)
        self.assertEqual(result['checked'], 107)

    def test_flows_matches_live_routes_and_counts_all_rows(self):
        self.ubus.write_text(json.dumps({'interface': [
            {'interface': 'wan', 'up': True, 'proto': 'dhcp', 'device': 'eth0', 'l3_device': 'eth0',
             'ipv4-address': [{'address': '203.0.113.10', 'mask': 24}],
             'route': [{'target': '0.0.0.0', 'mask': 0, 'source': '0.0.0.0/0'}]},
            {'interface': 'wg0', 'up': True, 'proto': 'wireguard', 'device': 'wg0', 'l3_device': 'wg0',
             'ipv4-address': [{'address': '10.7.0.2', 'mask': 24}]},
        ]}))
        self.ct.write_text(''.join([
            self.line('192.168.1.10', '8.8.8.8', 100, 200, 0, 10001, 443, '203.0.113.10'),
            self.line('192.168.1.11', '1.1.1.1', 100, 100, 0, 10002, 443, '10.7.0.2'),
            self.line('192.168.1.12', '192.168.1.20', 100, 100, 0, 10003, 53, '192.168.1.20'),
            self.line('192.168.1.10', '8.8.8.8', 50, 0, 0, 10001, 443, '203.0.113.10'),
        ]))
        r = self.run_uc("""
let exits = liveRoutes();
let f = flows({ geoip: true, providers: true });
let q1 = flows({ q: '1.1.1.1', geoip: true, providers: true });
let q2 = flows({ q: 'google', geoip: true, providers: true });
let q3 = flows({ q: 'no-such-flow', geoip: true, providers: true });
let q4 = flows({ q: 'laptop', filters: { clients: { '192.168.1.10': 'laptop' } } });
let q5 = flows({ q: 'united states', geoip: true, filters: { countries: { US: 'united states' } } });
let q6 = flows({ q: 'private network', filters: { scopes: { private: 'private network' } } });
print(sprintf('%J', { exits: exits, f: f, q1: q1, q2: q2, q3: q3, q4: q4, q5: q5, q6: q6 }));
""")
        joins = {}
        for x in r['exits']:
            joins['|'.join([x['src'], x['sport'], x['dst'], x['dport'], x['protocol'].lower()])] = x
        f = r['f']
        self.assertEqual(f['total'], 4)
        self.assertEqual(f['matched'], 4)
        self.assertFalse(f['capped'])
        self.assertEqual(len(f['rows']), 4)
        self.assertEqual(f['rows'][0]['protocol'], 'TCP')
        self.assertEqual(f['rows'][0]['packets'], 2)
        self.assertEqual(f['rows'][0]['bytes'], 300)
        self.assertEqual(f['rows'][0]['route'], 'Direct')
        self.assertEqual(f['rows'][0]['exit'], 'eth0')
        self.assertEqual(f['rows'][0]['countryCode'], 'US')
        self.assertEqual(f['rows'][0]['provider'], 'Google')
        self.assertEqual(f['rows'][1]['route'], 'VPN')
        self.assertEqual(f['rows'][1]['exit'], 'wg0')
        self.assertEqual(f['rows'][1]['countryCode'], 'AU')
        self.assertNotIn('countryCode', f['rows'][2])
        self.assertNotIn('provider', f['rows'][2])
        self.assertEqual(f['rows'][3]['route'], 'Direct')
        for row in f['rows']:
            key = '|'.join([row['src'], row['sport'], row['dst'], row['dport'], row['protocol'].lower()])
            live = joins.get(key)
            if live:
                self.assertEqual(row.get('route'), live.get('route'))
                self.assertEqual(row.get('exit'), live.get('exit'))
                self.assertEqual(row.get('app'), live.get('app'))
        self.assertEqual(f['routeCounts'], {'all': 4, 'direct': 2, 'vpn': 1, 'unknown': 1})
        self.assertEqual(f['protocolsByRoute']['all'], {'TCP': 4})
        self.assertEqual(f['protocolsByRoute']['direct'], {'TCP': 2})
        self.assertEqual(r['q1']['rows'], [f['rows'][1]])
        self.assertEqual(r['q1']['routeCounts'], {'all': 1, 'direct': 0, 'vpn': 1, 'unknown': 0})
        self.assertEqual(r['q2']['matched'], 2)
        self.assertEqual(r['q2']['routeCounts'], {'all': 2, 'direct': 2, 'vpn': 0, 'unknown': 0})
        self.assertEqual(r['q3']['matched'], 0)
        self.assertEqual(r['q3']['rows'], [])
        self.assertEqual(r['q3']['total'], 4)
        self.assertEqual(r['q4']['matched'], 2)
        self.assertEqual(r['q5']['matched'], 2)
        self.assertEqual(r['q6']['matched'], 1)

    def test_flows_caps_top_rows_but_keeps_exact_counts_and_server_search(self):
        self.ubus.write_text(json.dumps({'interface': [
            {'interface': 'wan', 'up': True, 'proto': 'dhcp', 'device': 'eth0', 'l3_device': 'eth0',
             'ipv4-address': [{'address': '203.0.113.10', 'mask': 24}],
             'route': [{'target': '0.0.0.0', 'mask': 0, 'source': '0.0.0.0/0'}]},
        ]}))
        lines = [self.line('192.168.1.10', '8.8.8.8', i, 0, 0, 10000 + i, 443, '203.0.113.10')
                 for i in range(1, 2101)]
        self.ct.write_text(''.join(lines))
        r = self.run_uc("""
let f = flows({});
let q = flows({ q: '10005' });
let all = flows({ q: '192.168.1.10' });
let direct = flows({ q: 'direct' });
print(sprintf('%J', { f: f, q: q, all: all, direct: direct }));
""")
        f = r['f']
        self.assertTrue(f['capped'])
        self.assertEqual(f['total'], 2100)
        self.assertEqual(f['matched'], 2100)
        self.assertEqual(len(f['rows']), 1000)
        self.assertEqual(f['rows'][0]['bytes'], 2100)
        self.assertEqual(f['rows'][-1]['bytes'], 1101)
        self.assertNotIn(1100, [x['bytes'] for x in f['rows']])
        self.assertEqual(f['routeCounts'], {'all': 2100, 'direct': 256, 'vpn': 0, 'unknown': 1844})
        self.assertEqual(f['protocolsByRoute']['all'], {'TCP': 2100})
        self.assertEqual(f['protocolsByRoute']['direct'], {'TCP': 256})
        self.assertEqual(f['protocolsByRoute']['unknown'], {'TCP': 1844})
        self.assertEqual(r['q']['matched'], 1)
        self.assertFalse(r['q']['capped'])
        self.assertEqual(r['q']['rows'][0]['sport'], '10005')
        self.assertTrue(r['all']['capped'])
        self.assertEqual(r['all']['matched'], 2100)
        self.assertFalse(r['direct']['capped'])
        self.assertEqual(r['direct']['matched'], 256)
        self.assertTrue(all(x['route'] == 'Direct' for x in r['direct']['rows']))


    def test_flows_join_collision_leaves_both_unclassified(self):
        self.ubus.write_text(json.dumps({'interface': [
            {'interface': 'wan', 'up': True, 'proto': 'dhcp', 'device': 'eth0', 'l3_device': 'eth0',
             'ipv4-address': [{'address': '203.0.113.10', 'mask': 24}],
             'route': [{'target': '0.0.0.0', 'mask': 0, 'source': '0.0.0.0/0'}]},
            {'interface': 'wg0', 'up': True, 'proto': 'wireguard', 'device': 'wg0', 'l3_device': 'wg0',
             'ipv4-address': [{'address': '10.7.0.2', 'mask': 24}]},
        ]}))
        l1 = self.line('192.168.1.10', '8.8.8.8', 100, 0, 0, 10001, 443, '203.0.113.10').replace('mark=0', 'zone=1 mark=0')
        l2 = self.line('192.168.1.10', '8.8.8.8', 100, 0, 0, 10001, 443, '10.7.0.2').replace('mark=0', 'zone=2 mark=0')
        self.ct.write_text(l1 + l2)
        r = self.run_uc("let f = flows({}); print(sprintf('%J', f));")
        self.assertEqual(r['total'], 2)
        self.assertEqual(len(r['rows']), 2)
        self.assertTrue(all('route' not in x for x in r['rows']))
        self.assertEqual(r['routeCounts'], {'all': 2, 'direct': 0, 'vpn': 0, 'unknown': 2})
        self.assertEqual(r['protocolsByRoute']['unknown'], {'TCP': 2})

    def test_flows_scans_past_65536_for_exact_counts(self):
        self.ubus.write_text(json.dumps({'interface': [
            {'interface': 'wan', 'up': True, 'proto': 'dhcp', 'device': 'eth0', 'l3_device': 'eth0',
             'ipv4-address': [{'address': '203.0.113.10', 'mask': 24}],
             'route': [{'target': '0.0.0.0', 'mask': 0, 'source': '0.0.0.0/0'}]},
        ]}))
        lines = []
        for i in range(1, 65541):
            dst = f'93.{1 + (i // 250) % 250}.{1 + i % 250}.{1 + i // 62500}'
            lines.append(self.line('192.168.1.10', dst, i, 0, 0, 443, 443, '203.0.113.10'))
        self.ct.write_text(''.join(lines))
        r = self.run_uc("let f = flows({}); let q = flows({ q: '93.13.41.2' }); print(sprintf('%J', { f: f, q: q }));", timeout=30)
        f = r['f']
        self.assertEqual(f['total'], 65540)
        self.assertEqual(f['matched'], 65540)
        self.assertEqual(len(f['rows']), 1000)
        self.assertTrue(f['capped'])
        self.assertEqual(f['rows'][0]['bytes'], 65540)
        self.assertEqual(f['routeCounts']['all'], 65540)
        self.assertEqual(sum(f['protocolsByRoute']['all'].values()), 65540)
        self.assertEqual(r['q']['matched'], 1)
        self.assertEqual(r['q']['rows'][0]['bytes'], 65540)

    def test_flows_geo_lookup_cap_matches_browser_unique_destination_limit(self):
        lines = [self.line('192.168.1.10', f'11.0.{i // 250}.{1 + i % 250}', 100, 100, 0, 10000 + i, 443, '11.0.0.1')
                 for i in range(260)]
        self.ct.write_text(''.join(lines))
        r = self.run_uc("let f = flows({ geoip: true }); print(sprintf('%J', f));")
        self.assertEqual(r['total'], 260)
        self.assertEqual(sum(1 for x in r['rows'] if x.get('countryCode') == 'US'), 256)
        self.assertEqual(sum(1 for x in r['rows'] if 'countryCode' not in x), 4)

if __name__ == '__main__':
    unittest.main()
