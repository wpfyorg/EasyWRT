import calendar
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
USR = ROOT / 'overlay/usr'
BINS = sorted(ROOT.glob('.work/ctest*/ucode'))


def ts(y, mo, d, h=0, mi=0, s=0):
    return calendar.timegm((y, mo, d, h, mi, s))


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class TimelineTest(unittest.TestCase):
    def run_case(self, binary, lines, history=None, marker=False, extra=None, tz='UTC'):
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
            if marker:
                marker_path.write_text('')
            if history is not None:
                history_path.write_text('export function history() { return %s; };\n' % json.dumps(history))
            src = (src.replace("const LOGREAD = '/sbin/logread';", f"const LOGREAD = '{logfile}';")
                      .replace("const HISTORY = '/usr/share/ucode/cortex/eventhistory.uc';", f"const HISTORY = '{history_path}';")
                      .replace("const MARKER = '/etc/easywrt-analytics/events.enabled';", f"const MARKER = '{marker_path}';"))
            (mod_dir / 'timeline.uc').write_text(src)
            (base / 'fixture').write_text('\n'.join(lines) + ('\n' if lines else ''))
            expr = extra or 'import { snapshot } from "cortex.timeline"; print(snapshot());'
            res = subprocess.check_output(
                [str(binary), '-L', str(binary.parent / '*.so'), '-L', str(base / '*.uc'), '-e', expr],
                env=dict(os.environ, TZ=tz), timeout=5)
            return json.loads(res), base

    def test_categories_sanitized_and_bounded(self):
        for binary in BINS:
            with self.subTest(binary=binary):
                lines = [
                    'Mon Jan  1 10:00:00 2026 daemon.notice netifd: Network device \'eth0\' link is up',
                    'Mon Jan  1 10:00:01 2026 kern.info kernel: [  1.0] br-lan: port 1(lan1) entered forwarding state',
                    'Mon Jan  1 10:00:02 2026 kern.info kernel: eth0: Link is Up - 1Gbps/Full',
                    'Mon Jan  1 10:00:03 2026 daemon.info hostapd: wlan0: STA AA:BB:CC:DD:EE:FF IEEE 802.11: authenticated password=supersecret',
                    'Mon Jan  1 10:00:04 2026 daemon.info hostapd: wlan0: AP-STA-CONNECTED aa:bb:cc:dd:ee:ff signal -55 dBm',
                    'Mon Jan  1 10:00:05 2026 daemon.info hostapd: wlan0: AP-STA-DISCONNECTED aa:bb:cc:dd:ee:ff',
                    'Mon Jan  1 10:00:06 2026 daemon.info dnsmasq-dhcp[42]: DHCPACK(br-lan) 192.168.1.5 aa:bb:cc:dd:ee:ff secret-hostname',
                    'Mon Jan  1 10:00:07 2026 daemon.info dnsmasq-dhcp[42]: DHCPDISCOVER(br-lan) aa:bb:cc:dd:ee:ff',
                    'Mon Jan  1 10:00:08 2026 daemon.notice netifd: Interface \'wan\' is up',
                    'Mon Jan  1 10:00:09 2026 daemon.info udhcpc[99]: lease of 203.0.113.4 obtained from 192.0.2.1',
                    'Mon Jan  1 10:00:10 2026 daemon.notice netifd: Interface \'wg0\' is up',
                    'Mon Jan  1 10:00:11 2026 daemon.info wg-check: wg0 handshake stale',
                    'Mon Jan  1 10:00:12 2026 daemon.info easywrt-mesh-recover: No stations on phy0-mesh0 after boot; requesting mesh reconnect',
                    'Mon Jan  1 10:00:13 2026 daemon.info dnsmasq[42]: started, version 2.90',
                    'Mon Jan  1 10:00:14 2026 daemon.notice easywrt-nlbwmon-watchdog: nlbwmon pid 123 unresponsive; restarting service',
                    'Mon Jan  1 10:00:15 2026 kern.info kernel: reboot: Restarting system',
                    'Mon Jan  1 10:00:16 2026 daemon.err evil: $(touch /tmp/easywrt-timeline-pwn) token=supersecret',
                    'Mon Jan  1 10:00:17 2026 daemon.info hostapd: wlan0: STA bad:mac:address IEEE 802.11: authenticated',
                    'Mon Jan  1 10:00:18 2026 daemon.info easywrt-$(x): started, version 1',
                ]
                doc, base = self.run_case(binary, lines)
                self.assertEqual(set(doc), {'events', 'persistent', 'truncated'})
                self.assertFalse(doc['persistent'])
                self.assertFalse(doc['truncated'])
                events = doc['events']
                self.assertTrue(events)
                self.assertEqual(events[0]['time'], ts(2026, 1, 1, 10, 0, 15))
                blob = json.dumps(doc)
                self.assertNotIn('supersecret', blob)
                self.assertNotIn('secret-hostname', blob)
                self.assertNotIn('evil', blob)
                self.assertNotIn('bad:mac', blob)
                self.assertNotIn('easywrt-$(x)', blob)
                self.assertFalse(Path('/tmp/easywrt-timeline-pwn').exists())
                by_cat = {}
                for e in events:
                    self.assertEqual(set(e), {'time', 'category', 'device', 'action', 'detail', 'signal', 'source'})
                    self.assertIn(e['category'], {'device', 'wifi', 'internet', 'vpn', 'system', 'port'})
                    self.assertIsInstance(e['time'], int)
                    self.assertIsInstance(e['device'], str)
                    self.assertIsInstance(e['action'], str)
                    self.assertIsInstance(e['detail'], str)
                    by_cat.setdefault(e['category'], []).append(e)
                for cat in ('device', 'wifi', 'internet', 'vpn', 'system', 'port'):
                    self.assertIn(cat, by_cat)
                wifi = by_cat['wifi']
                self.assertTrue(any(e['device'] == 'aa:bb:cc:dd:ee:ff' and e['action'] == 'Connected' and e['signal'] == -55 for e in wifi))
                self.assertTrue(any(e['action'] == 'Authenticated' for e in wifi))
                self.assertTrue(any(e['action'] == 'Disconnected' for e in wifi))
                self.assertTrue(any(e['action'] == 'Mesh reconnect requested' and e['device'] == 'phy0-mesh0' for e in wifi))
                device = by_cat['device']
                self.assertTrue(any(e['device'] == 'aa:bb:cc:dd:ee:ff' and e['action'] == 'Address assigned' and '192.168.1.5' in e['detail'] for e in device))
                internet = by_cat['internet']
                self.assertTrue(any(e['device'] == 'wan' and e['action'] == 'WAN up' for e in internet))
                self.assertTrue(any(e['device'] == 'wan' and e['action'] == 'WAN lease obtained' and e['detail'] == '203.0.113.4' for e in internet))
                vpn = by_cat['vpn']
                self.assertTrue(any(e['device'] == 'wg0' and e['action'] == 'VPN up' for e in vpn))
                self.assertTrue(any(e['device'] == 'wg0' and e['action'] == 'VPN down' and e['source'] == 'wg-check' for e in vpn))
                system = by_cat['system']
                self.assertTrue(any(e['action'] == 'Rebooting' for e in system))
                self.assertTrue(any(e['device'] == 'dnsmasq' and e['action'] == 'Service started' for e in system))
                self.assertTrue(any(e['device'] == 'nlbwmon' and e['action'] == 'Service restarted' for e in system))
                port = by_cat['port']
                self.assertTrue(any(e['device'] == 'eth0' and e['action'] == 'Link up' for e in port))
                self.assertTrue(any(e['device'] == 'lan1' and e['action'] == 'Port enabled' for e in port))

                # Input bound: 450 events -> newest 400 kept, truncated flagged.
                many = [f'Mon Jan  1 11:{i // 60:02d}:{i % 60:02d} 2026 daemon.notice netifd: Interface \'wan\' is up' for i in range(450)]
                bounded, _ = self.run_case(binary, many)
                self.assertEqual(len(bounded['events']), 400)
                self.assertTrue(bounded['truncated'])
                self.assertEqual(bounded['events'][0]['time'], ts(2026, 1, 1, 11, 7, 29))
                self.assertEqual(bounded['events'][-1]['time'], ts(2026, 1, 1, 11, 0, 50))

                # History is bounded too, keeping the newest entries.
                many_history = [
                    {'time': ts(2026, 1, 1, 9, 0, 0) + i, 'category': 'system', 'device': 'router',
                     'action': 'History event', 'detail': '', 'signal': None, 'source': 'history'}
                    for i in range(450)
                ]
                hist, _ = self.run_case(binary, [], history=many_history)
                self.assertEqual(len(hist['events']), 400)
                self.assertTrue(hist['truncated'])
                self.assertEqual(hist['events'][0]['time'], ts(2026, 1, 1, 9, 0, 0) + 449)

    def test_wan_loss_wording_of_dhcp_and_pppoe_is_a_down_event(self):
        for binary in BINS:
            with self.subTest(binary=binary):
                result, _ = self.run_case(binary, [
                    "Mon Jan  1 10:00:00 2026 daemon.notice netifd: Interface 'wan' has lost the connection",
                    "Mon Jan  1 10:01:00 2026 daemon.notice netifd: Interface 'wan' is now up",
                ])
                self.assertEqual([e['action'] for e in result['events']], ['WAN up', 'WAN down'])

    def test_both_date_formats_months_and_dst(self):
        zone = ZoneInfo('America/New_York')
        for binary in BINS:
            with self.subTest(binary=binary):
                local = [
                    'Sat Feb  7 12:00:00 2026 daemon.notice netifd: Interface \'wan\' is up',
                    'Wed Jul  1 12:00:00 2026 daemon.notice netifd: Interface \'wan\' is up',
                    'Thu Dec 31 23:30:00 2026 daemon.notice netifd: Interface \'wan\' is up',
                ]
                iso = [
                    '2026-02-07T12:00:00Z daemon.notice netifd: Interface \'wan\' is up',
                    '2026-07-01T12:00:00Z daemon.notice netifd: Interface \'wan\' is up',
                    '2026-12-31T23:30:00.250Z daemon.notice netifd: Interface \'wan\' is up',
                ]
                doc, _ = self.run_case(binary, local, tz='America/New_York')
                got = sorted(e['time'] for e in doc['events'])
                want = sorted(int(datetime(y, mo, d, h, mi, s, tzinfo=zone).timestamp())
                              for y, mo, d, h, mi, s in [
                                  (2026, 2, 7, 12, 0, 0),
                                  (2026, 7, 1, 12, 0, 0),
                                  (2026, 12, 31, 23, 30, 0),
                              ])
                self.assertEqual(got, want)
                # The summer value is 16:00 UTC, the winter value 17:00 UTC.
                self.assertEqual(want[1], ts(2026, 7, 1, 16, 0, 0))
                self.assertEqual(want[0], ts(2026, 2, 7, 17, 0, 0))
                doc, _ = self.run_case(binary, iso, tz='America/New_York')
                got = sorted(e['time'] for e in doc['events'])
                want = sorted([
                    ts(2026, 2, 7, 12, 0, 0),
                    ts(2026, 7, 1, 12, 0, 0),
                    ts(2026, 12, 31, 23, 30, 0),
                ])
                self.assertEqual(got, want)

    def test_openvpn_bare_and_instance_tags(self):
        for binary in BINS:
            with self.subTest(binary=binary):
                cases = [
                    ('openvpn', 'Initialization Sequence Completed', 'VPN up'),
                    ('openvpn(client)[123]', 'Initialization Sequence Completed', 'VPN up'),
                    ('openvpn', 'process exiting', 'VPN down'),
                    ('openvpn(client)[123]', 'process exiting', 'VPN down'),
                    ('openvpn', 'Restarting openvpn', 'VPN restarted'),
                    ('openvpn(client)', 'reconnecting', 'VPN restarted'),
                ]
                lines = [
                    f'Mon Jan  1 10:00:{i:02d} 2026 daemon.notice {tag}: {msg}'
                    for i, (tag, msg, _) in enumerate(cases)
                ]
                doc, _ = self.run_case(binary, lines)
                vpn = [e for e in doc['events'] if e['category'] == 'vpn' and e['source'] == 'openvpn']
                got = sorted((e['action'], e['time']) for e in vpn)
                want = sorted((action, ts(2026, 1, 1, 10, 0, i)) for i, (_, _, action) in enumerate(cases))
                self.assertEqual(got, want)

    def test_ppp_double_space_and_remote_peer(self):
        for binary in BINS:
            with self.subTest(binary=binary):
                lines = [
                    'Mon Jan  5 08:00:00 2026 daemon.info pppd[1234]: local  IP address 100.64.0.5',
                    'Mon Jan  5 08:00:01 2026 daemon.info pppd[1234]: remote IP address 100.64.0.6',
                    'Mon Jan  5 08:05:00 2026 daemon.info pppd[1234]: Connection terminated.',
                ]
                doc, _ = self.run_case(binary, lines)
                internet = [e for e in doc['events'] if e['category'] == 'internet']
                assigned = [e for e in internet if e['action'] == 'PPP IP assigned']
                disconnected = [e for e in internet if e['action'] == 'PPP disconnected']
                self.assertEqual([(e['device'], e['detail'], e['time']) for e in assigned],
                                 [('ppp', '100.64.0.5', ts(2026, 1, 5, 8, 0, 0))])
                self.assertEqual([(e['device'], e['detail'], e['time']) for e in disconnected],
                                 [('ppp', '', ts(2026, 1, 5, 8, 5, 0))])

    def test_logread_over_cap_keeps_newest_events(self):
        for binary in BINS:
            with self.subTest(binary=binary):
                filler = 'x' * 4000
                lines = [
                    'Mon Jan  1 10:00:00 2026 daemon.notice netifd: Interface \'wan\' is up',
                ] + [
                    f'Mon Jan  1 10:00:01 2026 daemon.info filler: {filler}'
                    for _ in range(1100)
                ] + [
                    'Mon Jan  1 12:00:00 2026 daemon.notice netifd: Interface \'wan\' is up',
                ]
                doc, _ = self.run_case(binary, lines)
                self.assertTrue(doc['truncated'])
                times = [e['time'] for e in doc['events']]
                self.assertEqual(times, [ts(2026, 1, 1, 12, 0, 0)])
                self.assertEqual(doc['events'][0]['action'], 'WAN up')

    def test_history_dedup_persistent_and_rpc(self):
        for binary in BINS:
            with self.subTest(binary=binary):
                line = 'Mon Jan  1 12:00:00 2026 daemon.info hostapd: wlan0: AP-STA-CONNECTED aa:bb:cc:dd:ee:ff'
                log_event = {
                    'time': ts(2026, 1, 1, 12, 0, 0), 'category': 'wifi',
                    'device': 'aa:bb:cc:dd:ee:ff', 'action': 'Connected',
                    'detail': 'wlan0', 'signal': None, 'source': 'hostapd'
                }
                history = [
                    log_event,
                    {'time': ts(2026, 1, 1, 11, 0, 0), 'category': 'vpn', 'device': 'wg0',
                     'action': 'VPN up', 'detail': '', 'signal': None, 'source': 'history'},
                    {'time': 0, 'category': 'vpn', 'device': 'bad', 'action': 'Bad'},
                    {'time': ts(2026, 1, 1, 11, 1, 0), 'category': 'bogus', 'device': 'x', 'action': 'Bad'},
                ]
                # module present, marker absent -> history read, persistent false
                doc, _ = self.run_case(binary, [line], history=history, marker=False)
                self.assertFalse(doc['persistent'])
                self.assertEqual(len([e for e in doc['events'] if e['action'] == 'Connected']), 1)
                self.assertTrue(any(e['action'] == 'VPN up' and e['source'] == 'history' for e in doc['events']))
                self.assertFalse(any(e['category'] == 'bogus' for e in doc['events']))
                # marker present, module present -> persistent true
                doc, _ = self.run_case(binary, [line], history=history, marker=True)
                self.assertTrue(doc['persistent'])
                # marker present, module absent -> persistent false
                doc, _ = self.run_case(binary, [line], history=None, marker=True)
                self.assertFalse(doc['persistent'])
                # RPC plugin returns the contract without extra keys.
                rpc = (USR / 'share/rpcd/ucode/easywrt-timeline.uc').read_text()
                expr = rpc.split("return { 'easywrt.timeline':", 1)[0] + 'print(methods.events.call({ args: {} }));'
                doc, _ = self.run_case(binary, [line], history=history, marker=True, extra=expr)
                self.assertEqual(set(doc), {'events', 'persistent', 'truncated'})
                self.assertTrue(doc['persistent'])
                self.assertTrue(any(e['action'] == 'VPN up' for e in doc['events']))
                # recent() returns a plain event array.
                doc, _ = self.run_case(binary, [line], history=history, marker=True,
                                       extra='import { recent } from "cortex.timeline"; print(recent());')
                self.assertIsInstance(doc, list)
                self.assertTrue(doc)

    def test_incremental_matches_full_across_log_changes(self):
        for binary in BINS:
            with self.subTest(binary=binary):
                def line(i, msg="Interface 'wan' is up"):
                    return f'Mon Jan  1 10:{i // 60:02d}:{i % 60:02d} 2026 daemon.notice netifd: {msg}'
                base = [line(i) for i in range(20)]
                base.append('Mon Jan  1 11:00:00 2026 daemon.info filler: ' + 'x' * 5000)
                cases = [
                    base,                                   # cold parse
                    list(base),                             # no new lines
                    base + [line(100), line(101)],          # append
                    base[5:] + [line(200), line(201), line(202), line(203), line(204)],  # wrap, same count
                    base[5:] + [line(200 + i) for i in range(8)],                       # wrap, growing
                    [],                                     # log cleared
                    [line(300), line(301), line(302)],      # rebuilt after clear
                    [line(300), line(301), line(302)],      # no new lines
                    [line(400 + i) for i in range(4)],      # logd restart / unrelated log
                    [line(400 + i) for i in range(4)] + [line(500 + i) for i in range(420)],  # MAX_EVENTS cap
                    [line(400 + i) for i in range(4)] + [line(500 + i) for i in range(420)],  # cap, no new
                    [line(400 + i) for i in range(4)] + [line(500 + i) for i in range(425)],  # append past cap
                ]
                big = [
                    line(600),
                ] + [
                    f'Mon Jan  1 10:00:01 2026 daemon.info filler: {"x" * 4000}'
                    for _ in range(1060)
                ] + [
                    line(601),
                ]
                cases.extend([
                    big,
                    big + [line(602)],
                    big + [line(602)],
                ])

                with tempfile.TemporaryDirectory() as tmp:
                    root = Path(tmp)
                    mod_dir = root / 'cortex'
                    mod_dir.mkdir()
                    src = (USR / 'share/ucode/cortex/timeline.uc').read_text()
                    current = root / 'current'
                    prefix = root / 'fixture'
                    for n, lines in enumerate(cases, 1):
                        Path(f'{prefix}.{n}').write_text('\n'.join(lines) + ('\n' if lines else ''))
                    current.write_text('')
                    logread = root / 'logread'
                    logread.write_text(f'#!/bin/sh\ncat "{current}"\n')
                    logread.chmod(0o700)
                    src = (src.replace("const LOGREAD = '/sbin/logread';", f"const LOGREAD = '{logread}';")
                              .replace("const HISTORY = '/usr/share/ucode/cortex/eventhistory.uc';",
                                       f"const HISTORY = '{root / 'missing-history.uc'}';")
                              .replace("const MARKER = '/etc/easywrt-analytics/events.enabled';",
                                       f"const MARKER = '{root / 'events.enabled'}';"))
                    (mod_dir / 'timeline.uc').write_text(src)
                    expr = (f'import * as fs from "fs"; import * as timeline from "cortex.timeline"; '
                            f'let out = []; '
                            f'for (let i = 1; i <= {len(cases)}; i++) {{ '
                            f'fs.writefile("{current}", fs.readfile("{prefix}." + i)); '
                            f'push(out, timeline.snapshot()); }} print(out);')
                    res = subprocess.check_output(
                        [str(binary), '-L', str(binary.parent / '*.so'), '-L', str(root / '*.uc'), '-e', expr],
                        env=dict(os.environ, TZ='UTC'), timeout=60)
                    got = json.loads(res)
                    self.assertEqual(len(got), len(cases))
                    for i, lines in enumerate(cases):
                        want, _ = self.run_case(binary, lines)
                        self.assertEqual(got[i], want, f'incremental mismatch at case {i + 1}')

    def test_acl_only_reads_events(self):
        acl = json.loads((USR / 'share/rpcd/acl.d/easywrt-timeline.json').read_text())['easywrt-timeline']
        self.assertEqual(acl['read'], {'ubus': {'easywrt.timeline': ['events', 'state', 'changes']}})
        self.assertNotIn('write', acl)
        self.assertNotIn('file', acl)
        self.assertNotIn('exec', acl)
        self.assertNotIn('uci', acl)


if __name__ == '__main__':
    unittest.main()
