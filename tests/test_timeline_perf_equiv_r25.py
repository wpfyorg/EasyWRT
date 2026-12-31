"""Old/new equivalence for the timeline sampler and device-state caches."""
import json
import shutil
import tempfile
import unittest
from pathlib import Path

from tests.test_devicestate import BINS, Sandbox

ROOT = Path(__file__).resolve().parents[1]
RPC = ROOT / 'overlay/usr/share/rpcd/ucode/easywrt-timeline.uc'


def old_modules(fx):
    """Turn the optimized copies back into the pre-change implementation."""
    p = fx.modules / 'timeline.uc'
    s = p.read_text()
    for name in ('storeModule', 'historyModule', 'stateModule'):
        s = s.replace(f'if ({name}) return {name};', f'if (false) return {name};')
    p.write_text(s)

    p = fx.modules / 'devicestate.uc'
    s = p.read_text()
    s = s.replace(
        "function docStamp() {\n"
        "\tlet file = statSig(STATES), dir = statSig(RAM_DIR, true);\n"
        "\treturn file != null && dir != null ? dir + '|' + file : null;\n"
        "}",
        "function docStamp() {\n\treturn null;\n}")
    s = s.replace(
        "\t\tfor (let mac, c in d.c || {}) {\n"
        "\t\t\tlet p = cur.clients[mac];\n"
        "\t\t\tlet x = copyClient(c);\n"
        "\t\t\tif (d.t >= from && d.t <= to && (!fmac || mac == fmac))\n"
        "\t\t\t\tadd(diff(mac, p, x, d.t), d.t);\n"
        "\t\t\tcur.clients[mac] = x;\n"
        "\t\t}",
        "\t\tfor (let mac, c in d.c || {}) {\n"
        "\t\t\tlet p = cur.clients[mac];\n"
        "\t\t\tif (d.t >= from && d.t <= to && (!fmac || mac == fmac))\n"
        "\t\t\t\tadd(diff(mac, p, copyClient(c), d.t), d.t);\n"
        "\t\t\tcur.clients[mac] = copyClient(c);\n"
        "\t\t}")
    s = s.replace(
        "\t\t\tlet d = doc.d[di++];\n"
        "\t\t\tfor (let mac, c in d.c || {}) cur.clients[mac] = c;",
        "\t\t\tapplyDelta(cur, doc.d[di]);\n"
        "\t\t\tdi++;")
    p.write_text(s)

    p = fx.base / 'easywrt-timeline.uc'
    s = p.read_text().replace(
        'if (optionalCache[name]) return optionalCache[name];',
        'if (false) return optionalCache[name];')
    p.write_text(s)


def line(sec, msg="Interface 'wan' is up", date='Jan  1'):
    return f'Mon {date} 12:00:{sec:02d} 2026 daemon.notice netifd: {msg}'


class TimelinePerfEquivTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.base = Path(self._tmp.name)

    def make(self, name, old):
        fx = Sandbox(self.base / name, BINS[0])
        (fx.modules / 'eventhistory.uc').write_text(
            (fx.modules / 'eventhistory.uc').read_text())
        shutil.copyfile(RPC, fx.base / 'easywrt-timeline.uc')
        fx.marker(True)
        if old:
            old_modules(fx)
        return fx

    def run_driver(self, fx, steps, times):
        current = fx.base / 'current-log'
        current.write_text('')
        step_paths = []
        client_paths = []
        for i, (log, clients) in enumerate(steps):
            lp = fx.base / f'step-{i}.log'
            lp.write_text(log)
            step_paths.append(str(lp))
            cp = fx.base / f'clients-{i}.json'
            cp.write_text(json.dumps({'updated': 1, 'clients': clients}))
            client_paths.append(str(cp))
        expr = f"""
import * as fs from 'fs';
import * as timeline from 'cortex.timeline';
import * as devicestate from 'cortex.devicestate';
import * as history from 'cortex.eventhistory';
const CURRENT = {json.dumps(str(current))};
const STEPS = {json.dumps(step_paths)};
const CLIENTS = {json.dumps(client_paths)};
const TIMES = {json.dumps(times)};
let out = [];
for (let i = 0; i < length(STEPS); i++) {{
  fs.writefile(CURRENT, fs.readfile(STEPS[i]));
  fs.writefile({json.dumps(str(fx.clientid / 'clients.json'))}, fs.readfile(CLIENTS[i]));
  let snap = timeline.snapshot();
  delete snap.time;
  let recent = timeline.recent();
  let ch = devicestate.changes({{ from: 0, to: 2000000000 }});
  let ticks = devicestate.changes({{ from: 0, to: 2000000000, ticks: 1 }});
  let st = devicestate.state({{ time: TIMES[i] }});
  let cap = devicestate.capture(TIMES[i]);
  let ev = history.capture();
  push(out, {{ snap, recent, ch, ticks, st, cap, ev }});
}}
print(out);
"""
        return fx.run_expr(expr, timeout=30)

    def test_old_and_new_match_across_log_lifecycle_and_restart(self):
        clients = {
            'aa:bb:cc:dd:ee:ff': {
                'name': 'phone', 'online': True, 'ip': '192.168.1.5',
                'uplink': {'id': 'wan', 'name': 'wan', 'kind': 'dhcp'},
                'band': '5', 'ssid': 'home', 'signal': -55, 'since': 100,
            }
        }
        clients2 = dict(clients)
        clients2['aa:bb:cc:dd:ee:ff'] = dict(clients['aa:bb:cc:dd:ee:ff'],
                                              online=False, signal=-70)
        log1 = '\n'.join([
            line(0),
            line(0, "Interface 'wan' has lost the connection"),  # same second
            line(1),
        ]) + '\n'
        log2 = log1 + line(1, "Interface 'wan' is up") + '\n'  # same second as last
        # logd ring buffer wraps: oldest lines disappear, new ones follow.
        log3 = '\n'.join([
            line(1, "Interface 'wan' has lost the connection"),
            line(1, "Interface 'wan' is up"),
            line(2),
            line(3),
        ]) + '\n'
        # Boot clock jump backwards, then forwards again.
        log4 = log3 + line(4, date='Dec 31') + '\n'
        log5 = log4 + line(5, date='Jan  1') + '\n'
        steps = [
            (log1, clients),
            (log1, clients),                    # idle
            (log2, clients),                    # same-second append
            (log2, clients),                    # idle
            (log3, clients2),                   # wrapped ring + state change
            (log3, clients2),                   # idle
            (log4, clients2),                   # clock jump at boot
            (log5, clients2),                   # forward again
        ]
        times = [1700000000, 1700000000, 1700000000, 1700000000,
                 1700000010, 1700000010, 1600000000, 1700000020]

        new = self.make('new', False)
        old = self.make('old', True)
        new_first = self.run_driver(new, steps, times)
        old_first = self.run_driver(old, steps, times)
        self.assertEqual(new_first, old_first)

        # Router restart: new process, same persisted RAM files and log.
        restart_steps = [(log5, clients2), (log5, clients2), (log1, clients2)]
        restart_times = [1700000030, 1700000030, 1600000000]
        new_restart = self.run_driver(new, restart_steps, restart_times)
        old_restart = self.run_driver(old, restart_steps, restart_times)
        self.assertEqual(new_restart, old_restart)

    def test_optional_module_appears_while_plugin_process_runs(self):
        results = {}
        for variant, old in (('new', False), ('old', True)):
            fx = self.make(variant, old)
            fx.write_clients({'aa:bb:cc:dd:ee:ff': {
                'name': 'phone', 'online': True, 'ip': '192.168.1.5',
                'uplink': {'id': 'wan', 'name': 'wan', 'kind': 'dhcp'},
                'band': '5', 'ssid': 'home', 'signal': -55, 'since': 100}})
            fx.capture(1700000000)
            dev = fx.modules / 'devicestate.uc'
            dev_src = fx.base / 'devicestate-src.uc'
            shutil.copyfile(dev, dev_src)
            dev.unlink()
            expr = f"""
import * as fs from 'fs';
import * as timeline from 'cortex.timeline';
let plugin = loadfile({json.dumps(str(fx.base / 'easywrt-timeline.uc'))})();
let obj = plugin['easywrt.timeline'];
let before = {{
  state: obj.state.call({{ args: {{}} }}),
  changes: obj.changes.call({{ args: {{ from: 0, to: 2000000000 }} }}),
  snap: timeline.snapshot(),
}};
  delete before.snap.time;
  delete before.state.time;
fs.writefile({json.dumps(str(dev))}, fs.readfile({json.dumps(str(dev_src))}));
let after = {{
  state: obj.state.call({{ args: {{}} }}),
  changes: obj.changes.call({{ args: {{ from: 0, to: 2000000000 }} }}),
  snap: timeline.snapshot(),
}};
  delete after.snap.time;
  delete after.state.time;
print({{ before, after }});
"""
            results[variant] = fx.run_expr(expr, timeout=20)
        self.assertEqual(results['new'], results['old'])
        self.assertEqual(results['new']['before']['state']['clients'], [])
        self.assertEqual(results['new']['before']['changes']['items'], [])
        self.assertEqual(len(results['new']['after']['state']['clients']), 1)
        self.assertIsNotNone(results['new']['after']['changes']['first'])


if __name__ == '__main__':
    unittest.main()
