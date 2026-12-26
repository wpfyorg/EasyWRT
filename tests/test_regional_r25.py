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

        src = REGIONAL.read_text()
        src = src.replace(
            "import * as fs from 'fs';",
            "import * as fs from 'fs';\n"
            f"function clock() {{ return +trim(fs.readfile('{self.clock}', 32)); }}")
        src = src.replace("'/proc/net/nf_conntrack'", repr(str(self.ct)))
        src = src.replace("'/proc/net/ip_conntrack'", repr(str(self.ct)))
        src = src.replace("'/proc/net/fib_trie'", repr(str(self.fib)))
        src = src.replace("'/proc/net/if_inet6'", repr(str(self.if6)))
        src = src.replace("'/sys/class/net'", repr(str(self.sysnet)))
        src = src.replace('time()', 'clock()')
        (self.tmp / 'regional.uc').write_text(src)

        (self.tmp / 'cortex/geoip.uc').write_text(f'''import * as fs from 'fs';
const CC = {{ '8.8.8.8': 'US', '1.1.1.1': 'AU', '9.9.9.9': 'de' }};
export function providersAvailable() {{ return true; }}
export function provider(ip) {{ return ip == '8.8.8.8' ? 'Google' : null; }}
export function lookup(ip) {{ return CC[ip] ?? null; }}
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

    def run_uc(self, body):
        script = self.tmp / 'run.uc'
        script.write_text("import * as fs from 'fs';\n"
                          "import { sample, summary, liveRoutes } from 'regional';\n" + body)
        out = subprocess.check_output(
            [str(UCODE), '-L', str(UCODE.parent / '*.so'),
             '-L', str(self.tmp / '*.uc'), str(script)],
            text=True, timeout=10)
        return json.loads(out.strip().splitlines()[-1])

    def line(self, src, dst, b1, b2, mark=0, sport=12345, dport=443, rdst=None):
        reply_dst = rdst if rdst is not None else src
        return (f"ipv4 2 tcp 6 100 ESTABLISHED src={src} dst={dst} sport={sport} dport={dport} "
                f"src={dst} dst={reply_dst} sport={dport} dport={sport} [ASSURED] "
                f"mark={mark} packets=1 bytes={b1} packets=1 bytes={b2} use=1\n")

    def test_delta_baseline_duplicate_reset_and_no_destination_persist(self):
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
        for days in (7, 30, 90):
            summary = self.run_uc(f"print(sprintf('%J', summary({days})));")
            self.assertEqual(summary['regions'][0]['providers'], {'Google': 1500})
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
            f"ipv6 10 udp 17 100 ESTABLISHED src={src} dst={dst} sport={sport} dport=53 "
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
            return (f"ipv4 2 icmp 1 29 src={src} dst={dst} type={typ} code={code} id={iid} "
                    f"src={dst} dst={src} type={rtyp} code={rcode} id={reply_id} "
                    f"mark=0 packets=1 bytes={b} use=1\n")

        def icmp6(src, dst, typ, code, iid, b, rid=None):
            reply_id = iid if rid is None else rid
            return (f"ipv6 10 icmpv6 58 120 src={src} dst={dst} type={typ} code={code} id={iid} "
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
            return (f"ipv4 2 gre 47 0 src={src} dst={dst} srckey={skey} dstkey={dkey} "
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

if __name__ == '__main__':
    unittest.main()
