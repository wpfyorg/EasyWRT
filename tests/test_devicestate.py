"""Device state history (time machine) tests on the host ucode runtime."""
import json
import os
import shlex
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CORTEX = ROOT / 'overlay/usr/share/ucode/cortex'
BINS = [p / 'ucode' for p in [ROOT / '.work/ctest25', ROOT / '.work/ctest', ROOT / '.work/geoip/ucode']
        if (p / 'ucode').is_file() and (p / 'fs.so').is_file()]


def rewrite(text, mapping):
    for old, new in sorted(mapping.items(), key=lambda item: -len(item[0])):
        text = text.replace(old, str(new))
    uid = os.getuid()
    return (text.replace('st.uid == 0', f'st.uid == {uid}')
                .replace('st.uid != 0', f'st.uid != {uid}')
                .replace('?.uid == 0', f'?.uid == {uid}'))


class Sandbox:
    def __init__(self, base, binary):
        self.base = Path(base).resolve()
        self.binary = binary
        self.root = self.base / 'root'
        self.modules = self.root / 'usr/share/ucode/cortex'
        self.etc_dir = self.root / 'etc/easywrt-analytics'
        self.ram_dir = self.root / 'tmp/easywrt-analytics'
        self.activity_dir = self.root / 'etc/easywrt-activity'
        self.clientid = self.root / 'tmp/cortex-clientid'
        self.aps_base = self.root / 'etc/easywrt-aps'
        self.aps_cache = self.root / 'tmp/easywrt-aps'
        self.logread = self.root / 'sbin/logread'
        self.log_fixture = self.base / 'logread.fixture'
        self.proc = self.root / 'proc/net'
        self.modules.mkdir(parents=True)
        (self.root / 'etc').mkdir(parents=True, exist_ok=True)
        (self.root / 'tmp').mkdir(parents=True, exist_ok=True)
        (self.root / 'sys/class/net').mkdir(parents=True, exist_ok=True)
        self.proc.mkdir(parents=True, exist_ok=True)
        self.logread.parent.mkdir(parents=True, exist_ok=True)
        mapping = {
            '/usr/share/ucode/cortex/eventhistory.uc': self.modules / 'eventhistory.uc',
            '/etc/easywrt-analytics': self.etc_dir,
            '/etc/easywrt-activity': self.activity_dir,
            '/tmp/easywrt-analytics': self.ram_dir,  # noqa: S108
            '/tmp/easywrt-log-drive': self.root / 'tmp/easywrt-log-drive',  # noqa: S108
            '/sbin/logread': self.logread,
            '/proc/net/': str(self.proc) + '/',
            '/sys/': str(self.root / 'sys') + '/',
            '/tmp/cortex-clientid': self.clientid,  # noqa: S108
            '/etc/easywrt-aps': self.aps_base,
            '/tmp/easywrt-aps': self.aps_cache,  # noqa: S108
        }
        for src in sorted(CORTEX.glob('*.uc')):
            (self.modules / src.name).write_text(rewrite(src.read_text(), mapping))
        self.log_fixture.write_text('')
        self.logread.write_text(
            '#!/bin/sh\n'
            f'cat {shlex.quote(str(self.log_fixture))}\n')
        self.logread.chmod(0o700)
        for name in ('nf_conntrack', 'ip_conntrack', 'fib_trie', 'if_inet6'):
            (self.proc / name).write_text('')

    def env(self):
        env = os.environ.copy()
        env['TZ'] = 'UTC'
        return env

    def run_expr(self, expr, timeout=15):
        cmd = [str(self.binary), '-L', str(self.binary.parent / '*.so'),
               '-L', str(self.root / 'usr/share/ucode' / '*.uc'), '-e', expr]
        result = subprocess.run(cmd, env=self.env(), capture_output=True,
                                text=True, timeout=timeout)
        if result.returncode != 0:
            raise AssertionError(f'ucode failed ({result.returncode}): {result.stderr}')
        return json.loads(result.stdout.strip().splitlines()[-1])

    def marker(self, on=True):
        if on:
            self.etc_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            p = self.etc_dir / 'events.enabled'
            p.write_text('1\n')
            p.chmod(0o600)
        else:
            p = self.etc_dir / 'events.enabled'
            if p.exists():
                p.unlink()

    def write_clients(self, clients):
        self.clientid.mkdir(parents=True, exist_ok=True)
        (self.clientid / 'clients.json').write_text(
            json.dumps({'updated': 1, 'clients': clients}))

    def write_ap(self, ap_id, name, ts, online, clients=None):
        d = self.aps_base / ap_id
        d.mkdir(parents=True, exist_ok=True)
        (d / 'name').write_text(name + '\n')
        self.aps_cache.mkdir(parents=True, exist_ok=True)
        (self.aps_cache / (ap_id + '.json')).write_text(json.dumps({
            'ts': ts, 'online': online, 'clients': clients or []
        }))

    def capture(self, t):
        return self.run_expr(
            f"import * as d from 'cortex.devicestate'; "
            f"print(sprintf('%J', d.capture({t})));")

    def state(self, t=None):
        arg = '' if t is None else f'{{ time: {t} }}'
        return self.run_expr(
            f"import * as d from 'cortex.devicestate'; "
            f"print(sprintf('%J', d.state({arg})));")

    def changes(self, start, end, mac=None):
        arg = f'{{ from: {start}, to: {end}'
        if mac:
            arg += f", mac: '{mac}'"
        arg += ' }'
        return self.run_expr(
            f"import * as d from 'cortex.devicestate'; "
            f"print(sprintf('%J', d.changes({arg})));")


MAC = 'aa:bb:cc:dd:ee:ff'
MAC2 = '00:11:22:33:44:55'


class DeviceStateSyntaxTest(unittest.TestCase):
    def test_older_ucode_requires_export_terminators(self):
        lines = iter((CORTEX / 'devicestate.uc').read_text().splitlines())
        for line in lines:
            if line.startswith('export function '):
                self.assertEqual(next((s for s in lines if s.startswith('}')), None), '};', line)


@unittest.skipUnless(BINS, 'requires local ucode with fs.so')
class DeviceStateTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.fx = Sandbox(self._tmp.name, BINS[0])

    def test_capture_loads_on_each_runtime_with_collection_off(self):
        for binary in BINS:
            with self.subTest(binary=binary):
                self.fx.binary = binary
                self.assertFalse(self.fx.capture(1767261600))

    def test_change_only_storage_and_offline_session(self):
        self.fx.marker()
        t0 = 1767261600
        self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': '192.168.1.10', 'last_seen': t0}})
        self.assertTrue(self.fx.capture(t0))
        stored = json.loads((self.fx.ram_dir / 'states.json').read_text())
        self.assertEqual(stored['first'], t0)
        self.assertEqual(stored['last'], t0)
        self.assertEqual(stored['d'], [])
        self.assertEqual(stored['key']['clients'][MAC]['online'], True)

        # An unchanged tick stores no new delta and leaves last alone.
        self.assertTrue(self.fx.capture(t0 + 30))
        stored = json.loads((self.fx.ram_dir / 'states.json').read_text())
        self.assertEqual(stored['d'], [])
        self.assertEqual(stored['last'], t0)

        # A state change creates exactly one delta.
        self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': '192.168.1.10', 'last_seen': 0}})
        self.assertTrue(self.fx.capture(t0 + 60))
        stored = json.loads((self.fx.ram_dir / 'states.json').read_text())
        self.assertEqual(len(stored['d']), 1)
        self.assertEqual(stored['d'][0]['t'], t0 + 60)

        rpc = (ROOT / 'overlay/usr/share/rpcd/ucode/easywrt-timeline.uc').read_text()
        rpc = rpc.split("return { 'easywrt.timeline':")[0].replace("import { snapshot } from 'cortex.timeline';", "function snapshot() {}")
        result = self.fx.run_expr(rpc + f"""
print([methods.state.call({{ args: {{ time: {t0} }} }}).time,
       methods.changes.call({{ args: {{ to: {t0} }} }}).items,
       methods.changes.call({{ args: {{ ticks: 1 }} }}).items]);
""")
        self.assertEqual(result, [t0, [], [{'time': t0 + 60}]])
        res = self.fx.changes(t0, t0 + 60)
        self.assertEqual(res['first'], t0)
        self.assertEqual(res['last'], t0 + 60)
        self.assertEqual(len(res['items']), 1)
        item = res['items'][0]
        self.assertEqual(item['kind'], 'offline')
        self.assertEqual(item['from'], True)
        self.assertEqual(item['to'], False)
        self.assertEqual(item['session'], 60)
        self.assertEqual(item['mac'], MAC)

        self.assertEqual(self.fx.state(t0)['clients'][0]['online'], True)
        self.assertEqual(self.fx.state(t0 + 60)['clients'][0]['online'], False)
        self.assertEqual(self.fx.state(t0)['clients'][0]['since'], t0)

    def test_state_at_past_time_roam_band_ip_and_aps(self):
        self.fx.marker()
        t0 = 1767261600
        ap1, ap2 = 'aabbccddeeff', '112233445566'
        self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': '192.168.1.10', 'last_seen': t0}})
        self.fx.write_ap(ap1, 'Living Room', t0, True,
                         [{'mac': MAC, 'name': 'Phone', 'ssid': 'Home', 'channel': 36, 'signal': -55}])
        self.fx.write_ap(ap2, 'Office', t0, True, [])
        self.assertTrue(self.fx.capture(t0))
        s0 = self.fx.state(t0)
        self.assertEqual(s0['first'], t0)
        c = s0['clients'][0]
        self.assertEqual(c['online'], True)
        self.assertEqual(c['uplink'], {'id': ap1, 'name': 'Living Room', 'kind': 'ap'})
        self.assertEqual(c['band'], '5')
        self.assertEqual(c['ssid'], 'Home')
        self.assertEqual(c['signal'], -55)
        self.assertEqual(c['since'], t0)
        self.assertEqual([(a['id'], a['online']) for a in s0['aps']],
                         [(ap2, True), (ap1, True)])

        t1 = t0 + 120
        self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': '192.168.1.11', 'last_seen': t1}})
        self.fx.write_ap(ap2, 'Office', t1, True,
                         [{'mac': MAC, 'name': 'Phone', 'ssid': 'Home', 'channel': 6, 'signal': -61}])
        self.fx.write_ap(ap1, 'Living Room', t1, True, [])
        self.assertTrue(self.fx.capture(t1))
        ch = self.fx.changes(t0, t1)
        kinds = {i['kind']: i for i in ch['items']}
        self.assertEqual(set(kinds), {'roamed', 'band', 'ip'})
        self.assertEqual(kinds['roamed']['from']['id'], ap1)
        self.assertEqual(kinds['roamed']['to']['id'], ap2)
        self.assertEqual(kinds['band']['from'], '5')
        self.assertEqual(kinds['band']['to'], '2.4')
        self.assertEqual(kinds['ip']['from'], '192.168.1.10')
        self.assertEqual(kinds['ip']['to'], '192.168.1.11')

        self.assertEqual(self.fx.state(t0)['clients'][0]['band'], '5')
        self.assertEqual(self.fx.state(t0)['clients'][0]['ip'], '192.168.1.10')
        self.assertEqual(self.fx.state(t1)['clients'][0]['band'], '2.4')
        self.assertEqual(self.fx.state(t1)['clients'][0]['ip'], '192.168.1.11')
        before = self.fx.state(t0 - 1)
        self.assertEqual(before['clients'], [])
        self.assertEqual(before['first'], t0)

        t2 = t0 + 600
        self.fx.write_ap(ap2, 'Office', t2, False, [])
        self.fx.write_ap(ap1, 'Living Room', t2, True, [])
        self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': '192.168.1.11', 'last_seen': t1}})
        self.assertTrue(self.fx.capture(t2))
        s2 = self.fx.state(t2)
        self.assertEqual(s2['clients'][0]['online'], False)
        self.assertEqual(s2['aps'][0]['id'], ap2)
        self.assertEqual(s2['aps'][0]['online'], False)
        off = [i for i in self.fx.changes(t1, t2)['items'] if i['kind'] == 'offline'][0]
        self.assertEqual(off['session'], 600)

    def test_ap_availability_changes(self):
        self.fx.marker()
        t0 = 1767261600
        ap, ap2 = 'aabbccddeeff', '112233445566'
        self.fx.write_clients({MAC2: {'name': 'Phone', 'ipaddr': '192.168.1.10', 'last_seen': t0}})
        # An AP that was already offline when recording started has not gone offline.
        self.fx.write_ap(ap2, 'Office', t0, False)
        self.assertTrue(self.fx.capture(t0))

        # Paired but not polled yet, then the first report, then a new name.
        (self.fx.aps_base / ap).mkdir()
        self.assertTrue(self.fx.capture(t0 + 10))
        self.fx.write_ap(ap, 'Hall', t0 + 20, True)
        self.assertTrue(self.fx.capture(t0 + 20))
        self.fx.write_ap(ap, 'Garage', t0 + 30, True)
        self.assertTrue(self.fx.capture(t0 + 30))
        self.assertEqual(self.fx.state(t0 + 30)['aps'][1], {'id': ap, 'name': 'Garage', 'online': True})
        self.assertEqual(self.fx.changes(t0, t0 + 30)['items'], [])

        # A restart clears the reports in RAM; the last known state stays.
        (self.fx.aps_cache / (ap + '.json')).unlink()
        self.assertTrue(self.fx.capture(t0 + 40))
        self.assertEqual(self.fx.changes(t0, t0 + 40)['items'], [])

        # A failed poll and a report that is too old both count as not reporting.
        self.fx.write_ap(ap, 'Garage', t0 + 50, False)
        self.assertTrue(self.fx.capture(t0 + 50))
        self.fx.write_ap(ap, 'Garage', t0 + 60, True)
        self.assertTrue(self.fx.capture(t0 + 60))
        self.assertTrue(self.fx.capture(t0 + 160))
        items = self.fx.changes(t0, t0 + 160)['items']
        self.assertEqual([(i['time'] - t0, i['kind'], i['mac'], i['name'], i['from'], i['to']) for i in items], [
            (160, 'ap_offline', MAC, 'Garage', True, False),
            (60, 'ap_online', MAC, 'Garage', False, True),
            (50, 'ap_offline', MAC, 'Garage', True, False)])

        self.assertEqual(self.fx.changes(t0, t0 + 160, mac=MAC.upper())['items'], items)
        self.assertEqual(self.fx.changes(t0, t0 + 160, mac=MAC2)['items'], [])
        self.assertEqual([i['kind'] for i in self.fx.changes(t0 + 55, t0 + 70)['items']], ['ap_online'])
        ticks = self.fx.run_expr(
            "import * as d from 'cortex.devicestate'; "
            f"print(sprintf('%J', d.changes({{ to: {t0 + 160}, ticks: 1 }}).items));")
        self.assertEqual([tick['time'] - t0 for tick in ticks], [50, 60, 160])

        # Removing an offline AP drops it from state; re-pairing the same MAC is not a recovery.
        shutil.rmtree(self.fx.aps_base / ap)
        (self.fx.aps_cache / (ap + '.json')).unlink()
        self.assertTrue(self.fx.capture(t0 + 200))
        self.assertEqual([a['id'] for a in self.fx.state(t0 + 200)['aps']], [ap2])
        self.fx.write_ap(ap, 'Hall', t0 + 240, True)
        self.assertTrue(self.fx.capture(t0 + 240))
        self.assertEqual(self.fx.changes(t0 + 161, t0 + 240)['items'], [])
        self.assertEqual(self.fx.state(t0 + 240)['aps'][1], {'id': ap, 'name': 'Hall', 'online': True})

        # A failed inventory scan must not drop tracked APs or lose a subsequent outage.
        saved_base = self.fx.aps_base.with_name('easywrt-aps.saved')
        self.fx.aps_base.rename(saved_base)
        self.fx.aps_base.write_text('not-a-directory')
        try:
            self.assertTrue(self.fx.capture(t0 + 250))
            self.assertEqual(self.fx.state(t0 + 250)['aps'][1], {'id': ap, 'name': 'Hall', 'online': True})
            self.assertEqual(self.fx.changes(t0 + 161, t0 + 250)['items'], [])
        finally:
            self.fx.aps_base.unlink()
            saved_base.rename(self.fx.aps_base)
        self.fx.write_ap(ap, 'Hall', t0 + 260, False)
        self.assertTrue(self.fx.capture(t0 + 260))
        self.assertEqual(
            [(i['time'] - t0, i['kind'], i['mac'], i['name'], i['from'], i['to'])
             for i in self.fx.changes(t0 + 161, t0 + 260)['items']],
            [(260, 'ap_offline', MAC, 'Hall', True, False)])

        # Pruning a removal delta into the keyframe preserves the deletion.
        pruned = self.fx.run_expr(
            "import * as d from 'cortex.devicestate'; "
            "let doc = { v: 1, first: 100, last: 200, "
            f"key: {{ clients: {{}}, aps: {{ '{ap}': {{ name: 'Garage', online: false }} }} }}, "
            f"d: [ {{ t: 150, c: {{}}, a: {{ '{ap}': null }} }}, {{ t: 200, c: {{}}, a: {{ '{ap}': {{ name: 'Hall', online: true }} }} }} ] }}; "
            "print(sprintf('%J', d.prune(doc, 180)));")
        self.assertEqual(pruned['key']['aps'], {})

    def test_sparse_ticks_after_clock_rollback(self):
        self.fx.marker()
        t0 = 1767261600
        for i, offset in enumerate((0, 550, 250), 1):
            t = t0 + offset
            self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': f'192.168.2.{i}', 'last_seen': t}})
            self.assertTrue(self.fx.capture(t))
        for end, expected in [(550, [250, 550]), (300, [250])]:
            ticks = self.fx.run_expr(
                "import * as d from 'cortex.devicestate'; "
                f"print(sprintf('%J', d.changes({{ to: {t0 + end}, ticks: 1 }}).items));")
            self.assertEqual([tick['time'] - t0 for tick in ticks], expected)

    def test_changes_newest_first_limit_and_mac_filter(self):
        self.fx.marker()
        t0 = 1767261600
        self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': '192.168.2.1', 'last_seen': t0}})
        self.assertTrue(self.fx.capture(t0))
        code = f'''
import * as fs from 'fs';
import * as d from 'cortex.devicestate';
let p = '{self.fx.clientid}/clients.json';
for (let i = 1; i <= 550; i++) {{
  let t = {t0} + i;
  fs.writefile(p, sprintf('%J', {{ clients: {{ '{MAC}': {{
    name: 'Phone', ipaddr: '192.168.3.' + ((i % 200) + 1), last_seen: t
  }} }} }}));
  d.capture(t);
}}
let r = d.changes({{ from: {t0}, to: {t0 + 550} }});
let ticks = d.changes({{ from: 0, to: {t0 + 550}, ticks: 1 }});
r.ticks = ticks.items;
r.cached = d.changes({{ from: 0, to: {t0 + 551}, ticks: 1, known: ticks.version }});
r.extended = d.changes({{ from: 0, to: {t0 + 55000}, ticks: 1 }}).items;
r.partial = d.changes({{ from: 0, to: {t0 + 3}, ticks: 1, known: ticks.version }}).items;
fs.writefile(p, sprintf('%J', {{ clients: {{ '{MAC}': {{ name: 'Phone', ipaddr: '192.168.3.222', last_seen: {t0 + 250} }} }} }}));
d.capture({t0 + 250});
r.rollback = d.changes({{ from: 0, to: {t0 + 550}, ticks: 1 }}).items;
print(sprintf('%J', r));
'''
        res = self.fx.run_expr(code)
        self.assertEqual(res['first'], t0)
        self.assertEqual(res['last'], t0 + 550)
        self.assertEqual(len(res['items']), 500)
        self.assertEqual(res['ticks'][0]['time'], t0 + 1)
        self.assertEqual(len(res['ticks']), 201)
        self.assertEqual(res['cached'], {'unchanged': True})
        self.assertEqual(res['extended'], res['ticks'])
        self.assertEqual(res['rollback'], res['ticks'])
        self.assertEqual(len(res['partial']), 3)
        times = [i['time'] for i in res['items']]
        self.assertEqual(times, sorted(times, reverse=True))
        self.assertEqual(times[0], t0 + 550)
        self.assertEqual(times[-1], t0 + 51)
        self.assertTrue(all(i['kind'] == 'ip' for i in res['items']))

        filtered = self.fx.changes(t0, t0 + 550, mac=MAC)
        self.assertEqual(len(filtered['items']), 500)
        none = self.fx.changes(t0, t0 + 550, mac=MAC2)
        self.assertEqual(none['items'], [])

        past = self.fx.state(t0 + 100)
        self.assertEqual(past['clients'][0]['ip'], '192.168.3.101')

    def test_changes_kind_filter_version_and_recording_flag(self):
        self.fx.marker(False)
        off = self.fx.changes(0, 10)
        self.assertEqual(off['recording'], False)
        self.assertEqual(off['items'], [])

        self.fx.marker()
        t0 = 1767261600
        self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': '192.168.2.1', 'last_seen': t0}})
        self.assertTrue(self.fx.capture(t0))
        self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': '192.168.2.1', 'last_seen': 0}})
        self.assertTrue(self.fx.capture(t0 + 1))
        code = f'''
import * as fs from 'fs';
import * as d from 'cortex.devicestate';
let p = '{self.fx.clientid}/clients.json';
for (let i = 2; i <= 552; i++) {{
  let t = {t0} + i;
  fs.writefile(p, sprintf('%J', {{ clients: {{ '{MAC}': {{
    name: 'Phone', ipaddr: '192.168.3.' + ((i % 200) + 1), last_seen: t
  }} }} }}));
  d.capture(t);
}}
let all = d.changes({{ from: {t0}, to: {t0 + 552} }});
let roams = d.changes({{ from: {t0}, to: {t0 + 552}, kind: 'roamed' }});
let offline = d.changes({{ from: {t0}, to: {t0 + 552}, kind: 'offline', version: '' }});
let cached = d.changes({{ from: {t0}, to: {t0 + 552}, kind: 'offline', version: offline.version }});
let other = d.changes({{ from: {t0}, to: {t0 + 552}, kind: 'roamed', version: offline.version }});
let open = d.changes({{ from: 0, to: 0, kind: 'roamed', version: '' }});
let openCached = d.changes({{ from: 0, to: 0, kind: 'roamed', version: open.version }});
print(sprintf('%J', {{
  all: all.items, roams: roams.items, offline: offline.items,
  cached: cached, other: other.items, version: offline.version,
  versionNoKind: d.changes({{ from: {t0}, to: {t0 + 552}, version: '' }}).version,
  openVersion: open.version, openCached: openCached
}}));
'''
        res = self.fx.run_expr(code)
        self.assertEqual(len(res['all']), 500)
        self.assertTrue(all(i['kind'] != 'offline' for i in res['all']))
        self.assertEqual(res['roams'], [])
        self.assertEqual([i['kind'] for i in res['offline']], ['offline'])
        self.assertEqual(res['offline'][0]['time'], t0 + 1)
        self.assertEqual(res['cached'], {'same': True, 'version': res['version']})
        self.assertEqual(res['other'], [])
        self.assertNotEqual(res['version'], res['versionNoKind'])
        # Open-ended queries keep a stable version between store changes.
        self.assertTrue(res['openVersion'].endswith('|0|0|||roamed'))
        self.assertEqual(res['openCached'], {'same': True, 'version': res['openVersion']})

    def test_size_cap_pruning_drops_oldest(self):
        self.fx.marker()
        t0 = 1000
        # Direct prune keeps the newest deltas and folds dropped ones into the keyframe.
        code = f'''
import * as d from 'cortex.devicestate';
let state = {{ name: 'Phone', online: true, ip: '10.0.0.0', uplink: null,
  band: '5', ssid: 'Home', signal: -50, since: {t0} }};
let doc = {{ v: 1, first: {t0}, last: {t0}, key: {{ clients: {{ '{MAC}': state }}, aps: {{}} }}, d: [] }};
for (let i = 1; i <= 200; i++) {{
  let s = {{ name: 'Phone', online: true, ip: '10.0.0.' + i, uplink: null,
    band: '5', ssid: 'Home', signal: -50, since: {t0} }};
  push(doc.d, {{ t: {t0} + i, c: {{ '{MAC}': s }}, a: {{}} }});
  doc.last = {t0} + i;
}}
let out = d.prune(doc, 2500);
print(sprintf('%J', {{
  size: length(sprintf('%J', out)), first: out.first, last: out.last,
  deltas: length(out.d), key_ip: out.key.clients['{MAC}'].ip,
  first_delta: out.d[0].t
}}));
'''
        r = self.fx.run_expr(code)
        self.assertLessEqual(r['size'], 2500)
        self.assertGreater(r['first'], t0)
        self.assertEqual(r['last'], t0 + 200)
        self.assertGreater(r['deltas'], 0)
        self.assertLess(r['first'], r['first_delta'])
        self.assertEqual(r['key_ip'], '10.0.0.' + str(r['first'] - t0))

        # Real capture prunes the flash cap to 1 MiB.
        self.fx.ram_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.fx.ram_dir.chmod(0o700)
        state = {'name': 'Phone', 'online': True, 'ip': '10.0.0.0',
                 'uplink': {'id': 'wired', 'name': 'Wired', 'kind': 'wired'},
                 'band': 'wired', 'ssid': None, 'signal': None, 'since': t0}
        big = {'v': 1, 'first': t0, 'last': t0, 'key': {'clients': {MAC: state}, 'aps': {}}, 'd': []}
        for i in range(1, 9001):
            st = dict(state, ip='10.0.1.' + str(i % 250))
            big['d'].append({'t': t0 + i, 'c': {MAC: st}, 'a': {}})
            big['last'] = t0 + i
        raw = json.dumps(big)
        self.assertGreater(len(raw), 1024 * 1024)
        path = self.fx.ram_dir / 'states.json'
        path.write_text(raw)
        path.chmod(0o600)
        new_t = big['last'] + 30
        self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': '192.168.9.9', 'last_seen': new_t}})
        self.assertTrue(self.fx.capture(new_t))
        pruned = path.read_text()
        self.assertLessEqual(len(pruned), 1024 * 1024)
        parsed = json.loads(pruned)
        self.assertGreater(parsed['first'], t0)
        self.assertEqual(parsed['last'], new_t)
        self.assertEqual(parsed['d'][-1]['t'], new_t)

        limits = self.fx.run_expr(
            "import * as s from 'cortex.analyticsstore'; "
            "print(sprintf('%J', { flash: s.limit('states') }));")
        self.assertEqual(limits['flash'], 1024 * 1024)
        usb = self.fx.etc_dir / 'usb.enabled'
        usb.write_text('1\n')
        usb.chmod(0o600)
        limits = self.fx.run_expr(
            "import * as s from 'cortex.analyticsstore'; "
            "print(sprintf('%J', { usb: s.limit('states') }));")
        self.assertEqual(limits['usb'], 16 * 1024 * 1024)

    def test_recording_off_returns_empty_shapes(self):
        t0 = 1767261600
        st = self.fx.state()
        self.assertIsNone(st['first'])
        self.assertIsNone(st['last'])
        self.assertEqual(st['clients'], [])
        self.assertEqual(st['aps'], [])
        ch = self.fx.changes(t0, t0 + 10)
        self.assertEqual(ch, {'first': None, 'last': None, 'items': [], 'recording': False})
        self.assertFalse(self.fx.capture(t0))
        self.assertFalse((self.fx.ram_dir / 'states.json').exists())

        self.fx.marker()
        self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': '192.168.1.10', 'last_seen': t0}})
        self.assertTrue(self.fx.capture(t0))
        self.assertEqual(len(self.fx.state(t0)['clients']), 1)
        self.fx.marker(False)
        self.assertEqual(self.fx.state(t0)['clients'], [])
        self.assertIsNone(self.fx.state(t0)['first'])
        self.assertEqual(self.fx.changes(t0, t0 + 1)['items'], [])

    def test_timeline_wifi_event_enrichment(self):
        self.fx.marker()
        t0 = 1767261600
        ap = 'aabbccddeeff'
        self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': '192.168.1.10', 'last_seen': t0}})
        self.fx.write_ap(ap, 'Living Room', t0, True,
                         [{'mac': MAC, 'name': 'Phone', 'ssid': 'Home', 'channel': 36, 'signal': -55}])
        self.assertTrue(self.fx.capture(t0))
        self.fx.log_fixture.write_text(
            'Mon Jan  1 10:00:00 2026 daemon.info hostapd: phy1-ap0: AP-STA-CONNECTED '
            f'{MAC} signal -60 dBm\n'
            'Mon Jan  1 10:00:01 2026 daemon.info hostapd: phy1-ap0: '
            f'STA {MAC} IEEE 802.11: authenticated\n')
        snap = self.fx.run_expr(
            "import * as t from 'cortex.timeline'; print(sprintf('%J', t.snapshot()));")
        events = {e['action']: e for e in snap['events']}
        connected = events['Connected']
        self.assertEqual(connected['detail'], 'phy1-ap0')
        self.assertEqual(connected['signal'], -60)
        self.assertEqual(connected['name'], 'Phone')
        self.assertEqual(connected['ip'], '192.168.1.10')
        self.assertEqual(connected['ssid'], 'Home')
        self.assertEqual(connected['band'], '5')
        auth = events['Authenticated']
        self.assertEqual(auth['signal'], -55)
        self.assertEqual(auth['band'], '5')

    def test_changes_version_token(self):
        self.fx.marker()
        t0 = 1767261600
        self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': '192.168.1.10', 'last_seen': t0}})
        self.assertTrue(self.fx.capture(t0))
        self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': '192.168.1.11', 'last_seen': t0 + 60}})
        self.assertTrue(self.fx.capture(t0 + 60))

        def changes(**kw):
            args = {'from': t0, 'to': t0 + 1000}
            args.update(kw)
            return self.fx.run_expr(
                "import * as d from 'cortex.devicestate'; "
                f"print(sprintf('%J', d.changes({json.dumps(args)})));")

        # No version argument: exactly today's reply.
        base = changes()
        self.assertEqual(set(base), {'first', 'last', 'items'})
        self.assertEqual(len(base['items']), 1)
        # First versioned call returns the full reply with a token.
        first = changes(version='')
        self.assertEqual(set(first), {'first', 'last', 'items', 'version'})
        self.assertEqual(first['items'], base['items'])
        ver = first['version']
        # Same version and unchanged store: short same reply.
        self.assertEqual(changes(version=ver), {'same': True, 'version': ver})
        # A new capture rewrites the store: new version and full list.
        self.fx.write_clients({MAC: {'name': 'Phone', 'ipaddr': '192.168.1.12', 'last_seen': t0 + 120}})
        self.assertTrue(self.fx.capture(t0 + 120))
        changed = changes(version=ver)
        self.assertNotIn('same', changed)
        self.assertNotEqual(changed['version'], ver)
        self.assertEqual(len(changed['items']), 2)
        self.assertEqual(changed['items'][0]['ip'], '192.168.1.12')
        # Different range or device filter gets its own full reply and token.
        other_range = changes(version=changed['version'], to=t0 + 61)
        self.assertNotIn('same', other_range)
        self.assertEqual(len(other_range['items']), 1)
        self.assertNotEqual(other_range['version'], changed['version'])
        other_mac = changes(version=changed['version'], mac=MAC2)
        self.assertNotIn('same', other_mac)
        self.assertEqual(other_mac['items'], [])
        self.assertNotEqual(other_mac['version'], changed['version'])
        # Corrupt store: empty full reply, then same until the file changes.
        (self.fx.ram_dir / 'states.json').write_text('{bad')
        corrupt = changes(version=changed['version'])
        self.assertNotIn('same', corrupt)
        self.assertEqual(corrupt['items'], [])
        self.assertIsNone(corrupt['first'])
        self.assertEqual(changes(version=corrupt['version']),
                         {'same': True, 'version': corrupt['version']})
        # Removed store and marker toggle change the token.
        (self.fx.ram_dir / 'states.json').unlink()
        missing = changes(version=corrupt['version'])
        self.assertNotIn('same', missing)
        self.assertEqual(missing['items'], [])
        self.assertIsNone(missing['first'])
        self.fx.marker(False)
        off = changes(version=missing['version'])
        self.assertNotIn('same', off)
        self.assertEqual(off['items'], [])
        self.fx.marker()
        on = changes(version=off['version'])
        self.assertNotIn('same', on)
        self.assertEqual(on['items'], [])

    def test_typical_home_size_estimate(self):
        self.fx.marker()
        t0 = 1767261600
        macs = [f'aa:bb:cc:dd:ee:{i:02x}' for i in range(8)]
        self.fx.write_clients({
            mac: {'name': f'Device {i}', 'ipaddr': f'192.168.1.{20 + i}', 'last_seen': t0}
            for i, mac in enumerate(macs)
        })
        self.assertTrue(self.fx.capture(t0))
        # 24 state changes over one day: joins/leaves, roams, band and IP changes.
        events = []
        for i in range(24):
            events.append((t0 + (i + 1) * 3600, macs[i % 8], f'192.168.1.{100 + i}'))
        code = f'''
import * as fs from 'fs';
import * as d from 'cortex.devicestate';
let p = '{self.fx.clientid}/clients.json';
let base = {json.dumps({mac: f'Device {i}' for i, mac in enumerate(macs)})};
let ips = {json.dumps({mac: f'192.168.1.{20 + i}' for i, mac in enumerate(macs)})};
for (let e in {json.dumps([[t, m, ip] for t, m, ip in events])}) {{
  let t = e[0], mac = e[1], ip = e[2];
  ips[mac] = ip;
  let clients = {{}};
  for (let m, n in base) clients[m] = {{ name: n, ipaddr: ips[m], last_seen: t }};
  fs.writefile(p, sprintf('%J', {{ clients }}));
  d.capture(t);
}}
print(sprintf('%J', {{ bytes: length(fs.readfile('{self.fx.ram_dir}/states.json')) }}));
'''
        res = self.fx.run_expr(code)
        per_client = res['bytes'] / len(macs)
        self.assertLess(per_client, 2000, f'{per_client:.1f} bytes per client per day')


if __name__ == '__main__':
    unittest.main()
