import calendar
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
USR = ROOT / 'overlay/usr'
BINS = sorted(ROOT.glob('.work/ctest*/ucode'))


def ts(y, mo, d, h=0, mi=0, s=0):
    return calendar.timegm((y, mo, d, h, mi, s))


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class TimelineWanTest(unittest.TestCase):
    def run_case(self, binary, lines):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            mod_dir = base / 'cortex'
            mod_dir.mkdir()
            src = (USR / 'share/ucode/cortex/timeline.uc').read_text()
            logfile = base / 'logread'
            logfile.write_text('#!/bin/sh\ncat "%s"\n' % (base / 'fixture'))
            logfile.chmod(0o700)
            history_path = mod_dir / 'eventhistory.uc'
            marker_path = base / 'events.enabled'
            src = (src.replace("const LOGREAD = '/sbin/logread';", f"const LOGREAD = '{logfile}';")
                      .replace("const HISTORY = '/usr/share/ucode/cortex/eventhistory.uc';", f"const HISTORY = '{history_path}';")
                      .replace("const MARKER = '/etc/easywrt-analytics/events.enabled';", f"const MARKER = '{marker_path}';"))
            (mod_dir / 'timeline.uc').write_text(src)
            (base / 'fixture').write_text('\n'.join(lines) + ('\n' if lines else ''))
            res = subprocess.check_output(
                [str(binary), '-L', str(binary.parent / '*.so'), '-L', str(base / '*.uc'),
                 '-e', 'import { snapshot } from "cortex.timeline"; print(snapshot());'],
                env=dict(os.environ, TZ='UTC'), timeout=5)
            return json.loads(res)

    def test_udhcpc_wan_leases_losses_and_noise_suppression(self):
        for binary in BINS:
            with self.subTest(binary=binary):
                lines = [
                    'Mon Jan  2 10:00:01 2026 daemon.notice netifd: wan (1234): udhcpc: lease of 203.0.113.10 obtained from 192.0.2.1, lease time 3600 token=secret1',
                    'Mon Jan  2 10:00:02 2026 daemon.notice netifd: wan2 (2234): udhcpc: lease of 198.51.100.20 obtained, lease time 86400',
                    'Mon Jan  2 10:00:03 2026 daemon.info udhcpc[99]: lease of 203.0.113.11 obtained from 192.0.2.1',
                    'Mon Jan  2 10:00:04 2026 daemon.info udhcpc[99]: wwan: lease of 10.20.30.40 obtained, lease time 7200',
                    'Mon Jan  2 10:00:20 2026 daemon.info udhcpc[99]: lease of 203.0.113.12 obtained',
                    'Mon Jan  2 10:00:21 2026 daemon.info udhcpc[99]: lease of 203.0.113.13 obtained, lease time 0',
                    'Mon Jan  2 10:00:22 2026 daemon.info udhcpc[99]: lease of 203.0.113.14 obtained, lease time 999999999999999999999',
                    'Mon Jan  2 10:00:23 2026 daemon.info udhcpc[99]: lease of 203.0.113.15 obtained, lease time 3600bad',
                    'Mon Jan  2 10:00:05 2026 daemon.notice netifd: wan (1234): udhcpc: deconfiguring interface eth1',
                    'Mon Jan  2 10:00:06 2026 daemon.notice netifd: wan (1234): udhcpc: lease lost, entering init state',
                    'Mon Jan  2 10:00:07 2026 daemon.info udhcpc[99]: no lease, failing',
                    'Mon Jan  2 10:00:08 2026 daemon.info udhcpc[99]: entering released state',
                    # Noise that must be suppressed
                    'Mon Jan  2 10:00:09 2026 daemon.notice netifd: wan (1234): udhcpc: sending renew to 192.0.2.1',
                    'Mon Jan  2 10:00:10 2026 daemon.notice netifd: wan (1234): udhcpc: sending discover',
                    'Mon Jan  2 10:00:11 2026 daemon.info udhcpc[99]: sending renew to 192.0.2.1',
                    'Mon Jan  2 10:00:12 2026 daemon.info udhcpc[99]: sending discover',
                    'Mon Jan  2 10:00:13 2026 daemon.notice netifd: wan (1234): udhcpc: sending select for 203.0.113.10',
                    # Non-WAN interfaces must be ignored
                    'Mon Jan  2 10:00:14 2026 daemon.notice netifd: lan (1234): udhcpc: lease of 192.168.1.50 obtained, lease time 3600',
                    'Mon Jan  2 10:00:15 2026 daemon.info udhcpc[99]: br-lan: lease of 192.168.1.51 obtained, lease time 3600',
                    'Mon Jan  2 10:00:16 2026 daemon.notice netifd: guest (4321): udhcpc: lease lost',
                    'Mon Jan  2 10:00:24 2026 daemon.info udhcpc[99]: pppoe-wan-secretpw: lease of 203.0.113.16 obtained, lease time 3600',
                    'Mon Jan  2 10:00:25 2026 daemon.info udhcpc[99]: wwan-secretssid: lease of 203.0.113.17 obtained, lease time 3600',
                    # Malformed or unspecified IPv4 must be rejected
                    'Mon Jan  2 10:00:17 2026 daemon.notice netifd: wan (1234): udhcpc: lease of 999.0.113.10 obtained, lease time 3600',
                    'Mon Jan  2 10:00:18 2026 daemon.info udhcpc[99]: lease of 203.0.113.10.5 obtained, lease time 3600',
                    'Mon Jan  2 10:00:19 2026 daemon.info udhcpc[99]: lease of 2001:db8::1 obtained, lease time 3600',
                    'Mon Jan  2 10:00:26 2026 daemon.info udhcpc[99]: lease of 0.0.0.0 obtained, lease time 3600',
                ]
                doc = self.run_case(binary, lines)
                blob = json.dumps(doc)
                self.assertNotIn('secret1', blob)
                self.assertNotIn('secretpw', blob)
                self.assertNotIn('secretssid', blob)
                self.assertNotIn('192.168.1.', blob)
                self.assertNotIn('999.0.113', blob)
                self.assertNotIn('0.0.0.0', blob)
                got = [(e['time'] - ts(2026, 1, 2, 10, 0, 0), e['category'], e['device'], e['action'], e['detail'], e['source'])
                       for e in reversed(doc['events'])]
                self.assertEqual(got, [
                    (1, 'internet', 'wan', 'WAN lease obtained', '203.0.113.10 (3600s)', 'udhcpc'),
                    (2, 'internet', 'wan2', 'WAN lease obtained', '198.51.100.20 (86400s)', 'udhcpc'),
                    (3, 'internet', 'wan', 'WAN lease obtained', '203.0.113.11', 'udhcpc'),
                    (4, 'internet', 'wwan', 'WAN lease obtained', '10.20.30.40 (7200s)', 'udhcpc'),
                    (5, 'internet', 'wan', 'WAN lease lost', '', 'udhcpc'),
                    (6, 'internet', 'wan', 'WAN lease lost', '', 'udhcpc'),
                    (7, 'internet', 'wan', 'WAN lease lost', '', 'udhcpc'),
                    (8, 'internet', 'wan', 'WAN lease released', '', 'udhcpc'),
                    (20, 'internet', 'wan', 'WAN lease obtained', '203.0.113.12', 'udhcpc'),
                    (21, 'internet', 'wan', 'WAN lease obtained', '203.0.113.13', 'udhcpc'),
                    (22, 'internet', 'wan', 'WAN lease obtained', '203.0.113.14', 'udhcpc'),
                    (23, 'internet', 'wan', 'WAN lease obtained', '203.0.113.15', 'udhcpc'),
                ])

    def test_ipv6_pd_wan6_odhcp6c_and_netifd(self):
        for binary in BINS:
            with self.subTest(binary=binary):
                lines = [
                    'Mon Jan  2 11:00:01 2026 daemon.info odhcp6c[512]: Got prefix 2001:0db8:0001::/56 preferred 3600 secret=tok2',
                    'Mon Jan  2 11:00:02 2026 daemon.notice netifd: wan6 (512): Prefix 2001:0db8:0002:0000::/60',
                    'Mon Jan  2 11:00:03 2026 daemon.notice netifd: wan_6 (513): odhcp6c: Assigning prefix 2001:db8:abcd::/48',
                    "Mon Jan  2 11:00:04 2026 daemon.notice netifd: Interface 'wan6' updated prefix 2001:db8:3::/56",
                    'Mon Jan  2 11:00:05 2026 daemon.info odhcp6c[512]: Lost prefix',
                    'Mon Jan  2 11:00:06 2026 daemon.notice netifd: wan6 (512): Prefix 2001:0db8:0001::/56 expired',
                    'Mon Jan  2 11:00:07 2026 daemon.notice netifd: wan6 (512): DHCPv6 lease lost',
                    'Mon Jan  2 11:00:08 2026 daemon.info odhcp6c[512]: No usable IPv6 prefix',
                    'Mon Jan  2 11:00:09 2026 daemon.info odhcp6c[512]: 2001:0db8::0001 preferred 3600 valid 7200',
                    'Mon Jan  2 11:00:41 2026 daemon.info odhcp6c[512]: 2001:db8::1/56 preferred 0 valid 0',
                    'Mon Jan  2 11:00:42 2026 daemon.info odhcp6c[512]: failed 2001:db8::1/56 preferred 3600 valid 7200',
                    'Mon Jan  2 11:00:10 2026 daemon.notice netifd: wan_6 (513): Address 2001:db8::2/64 preferred 1800',
                    # Uncompressed IPv6, ULA, trailing period, and delegated prefix loss
                    'Mon Jan  2 11:00:22 2026 daemon.info odhcp6c[512]: 2001:0db8:0001:0002:0000:0000:0000:0000/56 preferred 3600 valid 7200',
                    'Mon Jan  2 11:00:23 2026 daemon.info odhcp6c[512]: Got prefix fd00:1234::/48',
                    'Mon Jan  2 11:00:24 2026 daemon.info odhcp6c[512]: Lost delegated prefix 2001:db8:1::/56',
                    'Mon Jan  2 11:00:25 2026 daemon.info odhcp6c[512]: Lost prefix foo2001:db8::/56',
                    # Malformed, IPv4-in-IPv6, link-local, unspecified, loopback, multicast must be rejected
                    'Mon Jan  2 11:00:11 2026 daemon.info odhcp6c[512]: Got prefix 2001:db8::/0',
                    'Mon Jan  2 11:00:12 2026 daemon.info odhcp6c[512]: Got prefix 2001:db8::/129',
                    'Mon Jan  2 11:00:13 2026 daemon.info odhcp6c[512]: Got prefix 2001:db8:::1/56',
                    'Mon Jan  2 11:00:14 2026 daemon.info odhcp6c[512]: Got prefix 192.168.1.0/24',
                    'Mon Jan  2 11:00:15 2026 daemon.info odhcp6c[512]: Got prefix 2001:db8::/56bad',
                    'Mon Jan  2 11:00:16 2026 daemon.info odhcp6c[512]: Got address 2001:db8::zzzz/64',
                    'Mon Jan  2 11:00:26 2026 daemon.info odhcp6c[512]: Got prefix 2001:db8::/056',
                    'Mon Jan  2 11:00:27 2026 daemon.info odhcp6c[512]: Got address fe80::1/64',
                    'Mon Jan  2 11:00:28 2026 daemon.info odhcp6c[512]: Got prefix fe80::/64',
                    'Mon Jan  2 11:00:29 2026 daemon.info odhcp6c[512]: Got prefix ::/64',
                    'Mon Jan  2 11:00:30 2026 daemon.info odhcp6c[512]: Got address ::1/128',
                    'Mon Jan  2 11:00:31 2026 daemon.info odhcp6c[512]: Got prefix ff02::/64',
                    'Mon Jan  2 11:00:32 2026 daemon.info odhcp6c[512]: Got address ::ffff:c000:201/128',
                    'Mon Jan  2 11:00:33 2026 daemon.info odhcp6c[512]: Prefix 192.0.2.1/24 expired',
                    'Mon Jan  2 11:00:34 2026 daemon.info odhcp6c[512]: Prefix fe80::/64 expired',
                    'Mon Jan  2 11:00:35 2026 daemon.info odhcp6c[512]: Prefix 2001:db8::/0 expired',
                    # Non-WAN interfaces must be ignored
                    'Mon Jan  2 11:00:17 2026 daemon.notice netifd: lan (512): Got prefix 2001:db8:9::/64',
                    'Mon Jan  2 11:00:18 2026 daemon.info odhcp6c[512]: lan: Got prefix 2001:db8:9::/64',
                    "Mon Jan  2 11:00:19 2026 daemon.notice netifd: Interface 'lan' updated prefix 2001:db8:9::/64",
                    'Mon Jan  2 11:00:36 2026 daemon.info odhcp6c[512]: wwan-secret: Got prefix 2001:db8:9::/64',
                    'Mon Jan  2 11:00:40 2026 daemon.info odhcp6c[512]: DHCPv6: prefix expired on eth0/wan6',
                    # Noise / negative / error / removal phrasing must not emit delegated or assigned
                    'Mon Jan  2 11:00:20 2026 daemon.info odhcp6c[512]: Sending SOLICIT on eth1',
                    'Mon Jan  2 11:00:21 2026 daemon.info odhcp6c[512]: Failed to assign prefix 2001:db8:8::/56',
                    'Mon Jan  2 11:00:37 2026 daemon.info odhcp6c[512]: error: assigning prefix 2001:db8:8::/56',
                    'Mon Jan  2 11:00:38 2026 daemon.info odhcp6c[512]: Removing delegated prefix 2001:db8:8::/56',
                    'Mon Jan  2 11:00:39 2026 daemon.info odhcp6c[512]: Failed adding address 2001:db8:8::1/128',
                ]
                doc = self.run_case(binary, lines)
                blob = json.dumps(doc)
                self.assertNotIn('tok2', blob)
                self.assertNotIn('2001:db8:9::', blob)
                self.assertNotIn('2001:db8:8::', blob)
                self.assertNotIn('fe80', blob)
                self.assertNotIn('ff02', blob)
                self.assertNotIn('ffff', blob)
                self.assertNotIn('wwan-secret', blob)
                got = [(e['time'] - ts(2026, 1, 2, 11, 0, 0), e['category'], e['device'], e['action'], e['detail'], e['source'])
                       for e in reversed(doc['events'])]
                self.assertEqual(got, [
                    (1, 'internet', 'wan6', 'IPv6 prefix delegated', '2001:db8:1::/56', 'odhcp6c'),
                    (2, 'internet', 'wan6', 'IPv6 prefix delegated', '2001:db8:2::/60', 'netifd'),
                    (3, 'internet', 'wan_6', 'IPv6 prefix delegated', '2001:db8:abcd::/48', 'odhcp6c'),
                    (4, 'internet', 'wan6', 'IPv6 prefix delegated', '2001:db8:3::/56', 'netifd'),
                    (5, 'internet', 'wan6', 'IPv6 prefix lost', '', 'odhcp6c'),
                    (6, 'internet', 'wan6', 'IPv6 prefix lost', '2001:db8:1::/56', 'netifd'),
                    (7, 'internet', 'wan6', 'IPv6 prefix lost', '', 'netifd'),
                    (8, 'internet', 'wan6', 'IPv6 prefix lost', '', 'odhcp6c'),
                    (9, 'internet', 'wan6', 'WAN IPv6 assigned', '2001:db8::1/128', 'odhcp6c'),
                    (10, 'internet', 'wan_6', 'WAN IPv6 assigned', '2001:db8::2/64', 'netifd'),
                    (22, 'internet', 'wan6', 'IPv6 prefix delegated', '2001:db8:1:2::/56', 'odhcp6c'),
                    (23, 'internet', 'wan6', 'IPv6 prefix delegated', 'fd00:1234::/48', 'odhcp6c'),
                    (24, 'internet', 'wan6', 'IPv6 prefix lost', '2001:db8:1::/56', 'odhcp6c'),
                    (25, 'internet', 'wan6', 'IPv6 prefix lost', '', 'odhcp6c'),
                    (40, 'internet', 'wan6', 'IPv6 prefix lost', '', 'odhcp6c'),
                ])

    def test_iface_category_wan_variants(self):
        for binary in BINS:
            with self.subTest(binary=binary):
                # netifd interface up/down preserves the broader WAN classification
                # (including wwan_backup and pppoe-wan* variants used by WAN alerts).
                ifaces = ['wan', 'wan6', 'wan_6', 'wan2', 'wwan', 'wwan_backup', 'pppoe-wan', 'pppoe-wan2', 'pppoe-wan_alt', 'lan']
                lines = [
                    f"Mon Jan  2 12:00:{i:02d} 2026 daemon.notice netifd: Interface '{iface}' is now up"
                    for i, iface in enumerate(ifaces)
                ] + [
                    "Mon Jan  2 12:00:20 2026 daemon.notice netifd: Interface 'wwan_backup' is now down",
                    # Lease/prefix parsing keeps the tighter name filter so arbitrary suffixes are ignored.
                    "Mon Jan  2 12:00:21 2026 daemon.notice netifd: wwan_backup (1234): udhcpc: lease of 203.0.113.50 obtained, lease time 3600",
                    "Mon Jan  2 12:00:22 2026 daemon.notice netifd: Interface 'wwan_backup' updated prefix 2001:db8:7::/56",
                ]
                doc = self.run_case(binary, lines)
                up_by_dev = {e['device']: (e['category'], e['action']) for e in doc['events'] if e['action'] != 'WAN down'}
                for iface in ['wan', 'wan6', 'wan_6', 'wan2', 'wwan', 'wwan_backup', 'pppoe-wan', 'pppoe-wan2', 'pppoe-wan_alt']:
                    self.assertEqual(up_by_dev[iface], ('internet', 'WAN up'))
                self.assertEqual(up_by_dev['lan'], ('system', 'Interface up'))
                down = [e for e in doc['events'] if e['device'] == 'wwan_backup' and e['action'] == 'WAN down']
                self.assertEqual(len(down), 1)
                self.assertEqual(down[0]['category'], 'internet')
                self.assertFalse(any(e['action'] in ('WAN lease obtained', 'IPv6 prefix delegated') for e in doc['events']))

    def test_ppp_and_pppoe_events_and_validation(self):
        for binary in BINS:
            with self.subTest(binary=binary):
                lines = [
                    # Generic pppd lines (could be PPPoE, PPPoA, PPTP, etc.) use generic PPP labels
                    'Mon Jan  2 13:00:01 2026 daemon.info pppd[700]: local  IP address 198.51.100.7',
                    'Mon Jan  2 13:00:02 2026 daemon.info pppd[700]: remote IP address 198.51.100.1',
                    'Mon Jan  2 13:00:03 2026 daemon.info pppd[14]: Connection terminated.',
                    'Mon Jan  2 13:00:04 2026 daemon.info pppd[700]: LCP terminated by peer (User Request: secretreason)',
                    'Mon Jan  2 13:00:05 2026 daemon.info pppd[700]: No response to 5 echo-requests',
                    'Mon Jan  2 13:00:06 2026 daemon.err pppd[700]: PAP authentication failed password=secretpw',
                    'Mon Jan  2 13:00:07 2026 daemon.err pppd[700]: CHAP authentication failed user=secretuser',
                    # Explicit PPPoE lines report PPPoE
                    'Mon Jan  2 13:00:11 2026 daemon.warn pppd[700]: Timeout waiting for PADO packets',
                    'Mon Jan  2 13:00:12 2026 daemon.err pppd[700]: Unable to complete PPPoE Discovery',
                    'Mon Jan  2 13:00:13 2026 daemon.info pppd[700]: Session 42 terminated -- received PADT from peer',
                    'Mon Jan  2 13:00:14 2026 daemon.info pppd[700]: pppoe-wan: Connection terminated.',
                    'Mon Jan  2 13:00:15 2026 daemon.err pppd[700]: pppoe-wan: CHAP authentication failed user=secretuser2',
                    'Mon Jan  2 13:00:16 2026 daemon.info pppd[700]: pppoe-wan: local  IP address 198.51.100.8',
                    'Mon Jan  2 13:00:17 2026 daemon.info pppd[700]: PPPoE disconnected',
                    # Startup/negotiation noise must be suppressed
                    'Mon Jan  2 13:00:20 2026 daemon.info pppd[700]: PPPoE: remote disconnect disabled',
                    'Mon Jan  2 13:00:21 2026 daemon.info pppd[700]: pppoe auto-disconnect timeout 0',
                    'Mon Jan  2 13:00:18 2026 daemon.info pppd[700]: Plugin rp-pppoe.so loaded.',
                    'Mon Jan  2 13:00:19 2026 daemon.info pppd[700]: PPP session is 42',
                    # Invalid or unspecified IPv4 rejected
                    'Mon Jan  2 13:00:08 2026 daemon.info pppd[700]: local  IP address 300.1.2.3',
                    'Mon Jan  2 13:00:09 2026 daemon.info pppd[700]: local  IP address 0.0.0.0',
                    'Mon Jan  2 13:00:10 2026 daemon.info pppd[700]: local  IP address 198.51.100.7bad',
                ]
                doc = self.run_case(binary, lines)
                blob = json.dumps(doc)
                self.assertNotIn('secretpw', blob)
                self.assertNotIn('secretuser', blob)
                self.assertNotIn('secretreason', blob)
                self.assertNotIn('0.0.0.0', blob)
                got = [(e['time'] - ts(2026, 1, 2, 13, 0, 0), e['category'], e['device'], e['action'], e['detail'], e['source'])
                       for e in reversed(doc['events'])]
                self.assertEqual(got, [
                    (1, 'internet', 'ppp', 'PPP IP assigned', '198.51.100.7', 'pppd'),
                    (3, 'internet', 'ppp', 'PPP disconnected', '', 'pppd'),
                    (4, 'internet', 'ppp', 'PPP disconnected', '', 'pppd'),
                    (5, 'internet', 'ppp', 'PPP disconnected', '', 'pppd'),
                    (6, 'internet', 'ppp', 'PPP authentication failed', '', 'pppd'),
                    (7, 'internet', 'ppp', 'PPP authentication failed', '', 'pppd'),
                    (11, 'internet', 'pppoe', 'PPPoE discovery failed', '', 'pppd'),
                    (12, 'internet', 'pppoe', 'PPPoE discovery failed', '', 'pppd'),
                    (13, 'internet', 'pppoe', 'PPPoE disconnected', '', 'pppd'),
                    (14, 'internet', 'pppoe', 'PPPoE disconnected', '', 'pppd'),
                    (15, 'internet', 'pppoe', 'PPPoE authentication failed', '', 'pppd'),
                    (16, 'internet', 'pppoe', 'WAN IP assigned', '198.51.100.8', 'pppd'),
                    (17, 'internet', 'pppoe', 'PPPoE disconnected', '', 'pppd'),
                ])


if __name__ == '__main__':
    unittest.main()
