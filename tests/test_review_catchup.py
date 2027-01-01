"""Regression tests for review catch-up fixes."""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CORTEX = ROOT / 'overlay/usr/share/ucode/cortex'


def discover_ucode():
    found = []
    for p in sorted(ROOT.glob('.work/ctest*/ucode')):
        if p.is_file() and (p.parent / 'fs.so').is_file():
            found.append(p)
    extra = os.environ.get('UCODE_BIN') or shutil.which('ucode')
    if extra:
        p = Path(extra)
        if p.is_file() and (p.parent / 'fs.so').is_file() and p not in found:
            found.append(p)
    return found


BUILDS = discover_ucode()


def run_ucode(exe, mods, code):
    with tempfile.TemporaryDirectory() as tmp:
        mod = Path(tmp) / 'mod'
        (mod / 'cortex').mkdir(parents=True)
        for name in mods:
            (mod / 'cortex' / f'{name}.uc').write_text((CORTEX / f'{name}.uc').read_text())
        script = Path(tmp) / 'probe.uc'
        script.write_text(code)
        res = subprocess.run(
            [str(exe), '-L', str(exe.parent / '*.so'), '-L', str(mod / '*.uc'), str(script)],
            capture_output=True, text=True, timeout=15)
        if res.returncode != 0:
            raise AssertionError(f'{exe}: {res.stderr}\n{res.stdout}')
        return json.loads(res.stdout)


class LineBreakValidation(unittest.TestCase):
    @unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
    def test_time_and_netdev_reject_carriage_returns(self):
        for exe in BUILDS:
            out = run_ucode(exe, ['common', 'netdev', 'wifischedule'], '''
                import * as common from 'cortex.common';
                import * as wf from 'cortex.wifischedule';
                import { valid_netdev } from 'cortex.netdev';
                print(sprintf('%J', {
                    common_lf: common.parse_time('12:30\\n') == null,
                    common_cr: common.parse_time('12:30\\r') == null,
                    wf_cr: wf.parse_time('12:30\\r') == null,
                    netdev_cr: valid_netdev('eth0\\r') == false,
                    netdev_ok: valid_netdev('eth0') == true
                }));
            ''')
            self.assertTrue(all(out.values()), out)

    def test_speedtest_quotes_server_argument(self):
        src = (ROOT / 'overlay/usr/sbin/cortex-speedtest').read_text()
        self.assertIn("has_linebreak(server)", src)
        self.assertIn('--server ${shq(server)}', src)
