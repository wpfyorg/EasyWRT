"""Host tests for the managed DNS lifecycle with fixture UCI, probe and ownership paths."""
from pathlib import Path
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
MODULE = ROOT / 'overlay/usr/share/ucode/cortex/dns_lifecycle.uc'
OWNERSHIP = ROOT / 'overlay/usr/share/ucode/cortex/service_ownership.uc'
PROBE_HELPER = ROOT / 'overlay/usr/libexec/easywrt-dns-probe'

CLEAN_DHCP = """config dnsmasq
\toption domainneeded '1'
\toption localise_queries '1'
\toption local '/lan/'
\toption domain 'lan'
\toption authoritative '1'
\toption readethers '1'
\toption leasefile '/tmp/dhcp.leases'
\toption resolvfile '/tmp/resolv.conf.d/resolv.conf.auto'
\toption port '53'

config dhcp 'lan'
\toption interface 'lan'
\toption start '100'
\toption limit '150'
\toption leasetime '12h'

config host
\toption name 'nas'
\toption mac '00:11:22:33:44:55'
\toption ip '192.168.1.10'
"""

ADGUARD_DNS = """http:
  address: 127.0.0.1:3081
dns:
  port: 3053
  upstream_dns:
    - 1.1.1.1
"""

UCI_SCRIPT = r'''#!__PYTHON__
import json, os, re, sys
DHCP = __DHCP__
STATE = __STATE__
LOG = __LOG__
args = sys.argv[1:]
if args and args[0] == '-q':
    args = args[1:]
with open(LOG, 'a') as f:
    f.write(' '.join(args) + '\n')
try:
    control = json.load(open(STATE))
except Exception:
    control = {}
cmd = args[0] if args else ''
if cmd in control.get('fail_cmds', []) or any(s in ' '.join(args) for s in control.get('fail_contains', [])):
    sys.exit(1)
if cmd == 'commit':
    sys.exit(0)
if cmd not in ('get', 'delete', 'set', 'add_list'):
    sys.exit(1)
arg = args[1] if len(args) > 1 else ''
val = None
target = arg
if cmd in ('set', 'add_list'):
    if '=' not in arg:
        sys.exit(1)
    target, val = arg.split('=', 1)
m = re.match(r'^dhcp\.@dnsmasq\[(\d+)\](?:\.(.+))?$', target)
if not m:
    sys.exit(1)
idx = int(m.group(1))
opt = m.group(2)
lines = open(DHCP).read().splitlines(True) if os.path.exists(DHCP) else []

def sections():
    return [i for i, line in enumerate(lines) if re.match(r'^config\s+dnsmasq(\s|$)', line)]

def section_end(start):
    for j in range(start + 1, len(lines)):
        if re.match(r'^config\s+', lines[j]):
            return j
    return len(lines)

secs = sections()
if cmd == 'get':
    if idx >= len(secs):
        sys.exit(1)
    if opt is None:
        print('dnsmasq')
        sys.exit(0)
    start = secs[idx]
    end = section_end(start)
    vals = []
    for line in lines[start + 1:end]:
        mm = re.match(r'^\s*(option|list)\s+(\S+)\s+(.*?)\s*$', line)
        if mm and mm.group(2) == opt:
            v = mm.group(3).strip()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
                v = v[1:-1]
            if mm.group(1) == 'list':
                vals.append(v)
            else:
                print(v)
                sys.exit(0)
    if vals:
        print(' '.join(vals))
        sys.exit(0)
    sys.exit(1)
if idx >= len(secs):
    sys.exit(1)
start = secs[idx]
end = section_end(start)
if cmd == 'delete':
    keep = []
    for j, line in enumerate(lines):
        if start < j < end:
            mm = re.match(r'^\s*(option|list)\s+(\S+)\s+', line)
            if mm and mm.group(2) == opt:
                continue
        keep.append(line)
    lines = keep
else:
    keep = []
    for j, line in enumerate(lines):
        if start < j < end and cmd == 'set':
            mm = re.match(r'^\s*(option|list)\s+(\S+)\s+', line)
            if mm and mm.group(2) == opt:
                continue
        keep.append(line)
    lines = keep
    secs2 = sections()
    start2 = secs2[idx]
    end2 = section_end(start2)
    kind = 'option' if cmd == 'set' else 'list'
    lines.insert(end2, "\t%s %s '%s'\n" % (kind, opt, val))
open(DHCP, 'w').writelines(lines)
sys.exit(0)
'''

PROBE_SCRIPT = r'''#!__PYTHON__
import json, sys
STATE = __STATE__
LOG = __LOG__
args = sys.argv[1:]
with open(LOG, 'a') as f:
    f.write(' '.join(args) + '\n')
try:
    st = json.load(open(STATE))
except Exception:
    st = {}
action = args[0] if args else ''
if action == 'running':
    name = args[1] if len(args) > 1 else ''
    ok = bool(st.get('running', {}).get(name, False))
elif action in ('local', 'lan', 'filtering'):
    ok = bool(st.get(action, False))
else:
    sys.exit(2)
sys.exit(0 if ok else 1)
'''

INIT_SCRIPT = r'''#!__PYTHON__
import json, sys
STATE = __STATE__
LOG = __LOG__
args = sys.argv[1:]
with open(LOG, 'a') as f:
    f.write(' '.join(args) + '\n')
try:
    st = json.load(open(STATE))
except Exception:
    st = {}
if args and args[0] == 'reload':
    if st.get('reload_fail'):
        sys.exit(1)
    if st.get('reload_fail_times', 0) > 0:
        st['reload_fail_times'] -= 1
        json.dump(st, open(STATE, 'w'))
        sys.exit(1)
    if st.get('reload_fail_once'):
        st['reload_fail_once'] = False
        json.dump(st, open(STATE, 'w'))
        sys.exit(1)
sys.exit(0)
'''


def find_ucode():
    for build in (ROOT / '.work/ctest25', ROOT / '.work/ctest'):
        if (build / 'ucode').is_file():
            return build
    return None


def find_sha():
    tool = shutil.which('sha256sum')
    if tool:
        return tool, ''
    tool = shutil.which('shasum')
    if tool:
        return tool, '-a 256 '
    return None, None


class DnsLifecycle(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.build = find_ucode()
        if not cls.build:
            raise unittest.SkipTest('local ucode builds not found')
        cls.sha_tool, cls.sha_arg = find_sha()
        if not cls.sha_tool:
            raise unittest.SkipTest('sha256 tool not found')

    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='easywrt-dns-lifecycle-')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.dhcp = self.root / 'etc/config/dhcp'
        self.dhcp.parent.mkdir(parents=True)
        self.dhcp.write_text(CLEAN_DHCP)
        self.adguard = self.root / 'etc/adguardhome/adguardhome.yaml'
        self.adguard.parent.mkdir(parents=True)
        self.adguard.write_text(ADGUARD_DNS)
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.init_dir = self.root / 'init.d'
        self.init_dir.mkdir()
        self.lib = self.root / 'lib/cortex'
        self.lib.mkdir(parents=True)
        self.probe_state = self.root / 'probe_state.json'
        self.uci_state = self.root / 'uci_state.json'
        self.init_state = self.root / 'init_state.json'
        self.probe_log = self.root / 'probe.log'
        self.uci_log = self.root / 'uci.log'
        self.init_log = self.root / 'init.log'
        self.write_json(self.probe_state, {
            'running': {'dnsmasq': True, 'adguardhome': True},
            'local': True, 'lan': True, 'filtering': True,
        })
        self.write_json(self.uci_state, {})
        self.write_json(self.init_state, {})
        self.executable(self.bin / 'uci', UCI_SCRIPT
                        .replace('__PYTHON__', sys.executable)
                        .replace('__DHCP__', repr(str(self.dhcp)))
                        .replace('__STATE__', repr(str(self.uci_state)))
                        .replace('__LOG__', repr(str(self.uci_log))))
        self.executable(self.bin / 'probe', PROBE_SCRIPT
                        .replace('__PYTHON__', sys.executable)
                        .replace('__STATE__', repr(str(self.probe_state)))
                        .replace('__LOG__', repr(str(self.probe_log))))
        self.executable(self.init_dir / 'dnsmasq', INIT_SCRIPT
                        .replace('__PYTHON__', sys.executable)
                        .replace('__STATE__', repr(str(self.init_state)))
                        .replace('__LOG__', repr(str(self.init_log))))
        self.install_modules()

    def executable(self, path, text):
        path.write_text(text)
        path.chmod(0o755)

    def write_json(self, path, data):
        path.write_text(json.dumps(data))

    def read_json(self, path):
        return json.loads(path.read_text())

    def install_modules(self):
        root = str(self.root)
        own = OWNERSHIP.read_text()
        own = own.replace("'/etc/easywrt/service-ownership.json'", f"'{root}/easywrt/service-ownership.json'")
        own = own.replace("'/etc/easywrt/backups'", f"'{root}/easywrt/backups'")
        own = own.replace("'/etc/easywrt/transactions'", f"'{root}/easywrt/transactions'")
        prefixes = [f"'{root}/etc/config/'", f"'{root}/etc/adguardhome/'", f"'{root}/etc/easywrt-protection/'"]
        own = re.sub(r"const ALLOWED_PREFIXES = \[.*?\];",
                     "const ALLOWED_PREFIXES = [ " + ", ".join(prefixes) + " ];", own, count=1, flags=re.S)
        own = re.sub(r"const SHA_TOOLS = \[.*?\];",
                     "const SHA_TOOLS = [ [ %r, %r ] ];" % (self.sha_tool, self.sha_arg),
                     own, count=1, flags=re.S)
        fail_path = json.dumps(str(self.root / 'own-fail.json'))
        hook = """export function set_service(name, entry) {
	let __st = fs.lstat(__FAIL_PATH__);
	if (__st) {
		let __rule = null;
		try { __rule = json(fs.readfile(__FAIL_PATH__, 4096) ?? '{}'); } catch (e) { __rule = null; }
		if (type(__rule) == 'object') {
			let __hit = true;
			for (let __k in keys(__rule)) {
				if (__k == 'mode' || __k == 'origin') {
					if ((entry?.[__k] ?? null) != __rule[__k]) __hit = false;
				} else if (__k == 'account_owned' || __k == 'config_owned' || __k == 'dns_owned') {
					if ((entry?.[__k] === true) != __rule[__k]) __hit = false;
				}
			}
			if (__hit) return { ok: false, error: 'write' };
		}
	}""".replace('__FAIL_PATH__', fail_path)
        own = own.replace('export function set_service(name, entry) {', hook, 1)
        (self.lib / 'service_ownership.uc').write_text(own)
        src = MODULE.read_text()
        src = src.replace("'/etc/config/dhcp'", f"'{root}/etc/config/dhcp'")
        src = src.replace("'/etc/adguardhome/adguardhome.yaml'", f"'{root}/etc/adguardhome/adguardhome.yaml'")
        src = src.replace("'/sbin/uci'", f"'{root}/bin/uci'")
        src = src.replace("'/etc/init.d/dnsmasq'", f"'{root}/init.d/dnsmasq'")
        src = src.replace("'/usr/libexec/easywrt-dns-probe'", f"'{root}/bin/probe'")
        (self.lib / 'dns_lifecycle.uc').write_text(src)

    def call(self, expression):
        script = self.root / 'call.uc'
        script.write_text(
            "import * as dns from 'cortex.dns_lifecycle';\n"
            "let result = " + expression + ";\n"
            "print(sprintf('%J', result), '\\n');\n")
        res = subprocess.run(
            [str(self.build / 'ucode'), '-L', str(self.build), '-L', str(self.lib.parent), str(script)],
            capture_output=True, text=True, timeout=20)
        self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
        return json.loads(res.stdout)

    def set_probe(self, **changes):
        state = self.read_json(self.probe_state)
        for key, value in changes.items():
            if key == 'running':
                state['running'].update(value)
            else:
                state[key] = value
        self.write_json(self.probe_state, state)

    def set_uci_fail(self, **control):
        self.write_json(self.uci_state, control)

    def set_init(self, **control):
        self.write_json(self.init_state, control)

    def ownership(self):
        path = self.root / 'easywrt/service-ownership.json'
        return json.loads(path.read_text()) if path.exists() else None

    def dns_owned(self):
        state = self.ownership()
        if not state:
            return False
        return state.get('services', {}).get('adguard', {}).get('dns_owned') is True

    def backups(self):
        root = self.root / 'easywrt/backups/dns'
        return sorted(p.name for p in root.iterdir()) if root.exists() else []

    def tx_path(self):
        return self.root / 'easywrt/transactions/dns.json'

    # --- detect and plan -------------------------------------------------

    def test_clean_detect_and_plan(self):
        d = self.call('dns.detect()')
        self.assertTrue(d['ok'])
        self.assertTrue(d['dnsmasq_present'])
        self.assertTrue(d['dnsmasq_running'])
        self.assertEqual(d['servers'], [])
        self.assertEqual(d['port'], 53)
        self.assertTrue(d['adguard_active'])
        self.assertFalse(d['loop'])
        self.assertFalse(d['unsupported'])
        self.assertFalse(d['external_changes'])
        self.assertRegex(d['current_digest'], r'^[0-9a-f]{16}$')
        self.assertIsInstance(d['summary'], str)

        p = self.call('dns.plan_enable()')
        self.assertTrue(p['ok'], p)
        self.assertEqual(p['blockers'], [])
        self.assertEqual(p['warnings'], [])
        self.assertFalse(p['restore_available'])
        keys = [c['key'] for c in p['changes']]
        self.assertIn('dhcp.@dnsmasq[0].server', keys)
        self.assertIn('dhcp.@dnsmasq[0].noresolv', keys)
        self.assertIn('AdGuard Home', p['dns_impact'])
        self.assertIsNone(p['reason'])

    def test_loop_self_and_adguard(self):
        self.dhcp.write_text(CLEAN_DHCP.replace("\toption port '53'\n",
                                                "\toption port '53'\n\tlist server '127.0.0.1#53'\n"))
        d = self.call('dns.detect()')
        self.assertTrue(d['loop'])
        p = self.call('dns.plan_enable()')
        self.assertFalse(p['ok'])
        self.assertIn('loop', p['blockers'])
        r = self.call('dns.capture_and_apply()')
        self.assertFalse(r['ok'])
        self.assertEqual(r['error'], 'loop')
        self.assertEqual(self.dhcp.read_text(),
                         CLEAN_DHCP.replace("\toption port '53'\n",
                                            "\toption port '53'\n\tlist server '127.0.0.1#53'\n"))
        self.assertEqual(self.backups(), [])
        self.assertFalse(self.tx_path().exists())

        # dnsmasq points at AdGuard, and AdGuard points back at dnsmasq.
        self.dhcp.write_text(CLEAN_DHCP.replace("\toption port '53'\n",
                                                "\toption port '53'\n\tlist server '127.0.0.1#3053'\n"))
        self.adguard.write_text(ADGUARD_DNS.replace('    - 1.1.1.1\n', '    - 127.0.0.1:53\n'))
        d = self.call('dns.detect()')
        self.assertTrue(d['loop'])
        self.assertFalse(self.call('dns.plan_enable()')['ok'])

    def test_unsupported_custom_setups(self):
        fixtures = [
            CLEAN_DHCP.replace("\toption port '53'\n", "\toption port '5353'\n"),
            CLEAN_DHCP.replace("\toption port '53'\n",
                               "\toption port '53'\n\toption serversfile '/var/run/adblock-fast/dnsmasq.servers'\n"),
            CLEAN_DHCP.replace("\toption port '53'\n",
                               "\toption port '53'\n\tlist server '/corp/10.0.0.1'\n"),
            CLEAN_DHCP + "\nconfig dnsmasq 'second'\n\toption port '53'\n",
        ]
        for fixture in fixtures:
            with self.subTest(fixture=fixture.splitlines()[-1]):
                self.dhcp.write_text(fixture)
                d = self.call('dns.detect()')
                self.assertTrue(d['unsupported'], d)
                p = self.call('dns.plan_enable()')
                self.assertFalse(p['ok'])
                self.assertIn('unsupported', p['blockers'])
                self.assertFalse(self.call('dns.capture_and_apply()')['ok'])
                self.assertEqual(self.dhcp.read_text(), fixture)

    def test_blockers_for_inactive_or_conflicting_services(self):
        self.set_probe(running={'adguardhome': False})
        p = self.call('dns.plan_enable()')
        self.assertFalse(p['ok'])
        self.assertIn('adguard_inactive', p['blockers'])

        self.set_probe(running={'adguardhome': True, 'dnsmasq': False})
        p = self.call('dns.plan_enable()')
        self.assertIn('dnsmasq_not_running', p['blockers'])

        self.set_probe(running={'dnsmasq': True})
        self.adguard.write_text(ADGUARD_DNS.replace('  port: 3053', '  port: 53'))
        p = self.call('dns.plan_enable()')
        self.assertIn('port_conflict', p['blockers'])

    # --- apply, verification and rollback --------------------------------

    def test_capture_and_apply_preserves_dhcp_and_verifies(self):
        original = self.dhcp.read_text()
        result = self.call('dns.capture_and_apply()')
        self.assertTrue(result['ok'], result)
        self.assertIsNone(result['error'])
        self.assertTrue(result['verified'])
        self.assertTrue(result['backup_id'])
        self.assertEqual(result['steps'], ['backup', 'write', 'reload', 'verify', 'applied'])
        self.assertEqual(self.dhcp.read_text().count("config dhcp 'lan'"), 1)
        # DHCP sections and values are untouched; only the dnsmasq options changed.
        for line in original.splitlines():
            if line.startswith('\toption interface') or line.startswith('\toption leasetime') or \
               line.startswith("\toption name 'nas'") or line.startswith("\toption ip '192.168.1.10'"):
                self.assertIn(line, self.dhcp.read_text().splitlines())
        self.assertIn("list server '127.0.0.1#3053'", self.dhcp.read_text())
        self.assertIn("option noresolv '1'", self.dhcp.read_text())

        d = self.call('dns.detect()')
        self.assertEqual(d['servers'], ['127.0.0.1#3053'])
        self.assertFalse(d['external_changes'])
        self.assertFalse(d['loop'])
        self.assertFalse(d['unsupported'])

        tx = self.read_json(self.tx_path())
        self.assertEqual(tx['state'], 'applied')
        self.assertEqual(tx['backup_id'], result['backup_id'])
        self.assertTrue(self.dns_owned())
        self.assertIn(result['backup_id'], self.backups())

        v = self.call('dns.verify()')
        self.assertTrue(v['ok'])
        self.assertTrue(v['local_resolution'])
        self.assertTrue(v['lan_resolution'])
        self.assertTrue(v['filtering'])
        self.assertEqual(v['detail'], 'ok')

        # Already managed: no second write and no new backup.
        again = self.call('dns.capture_and_apply()')
        self.assertTrue(again['ok'])
        self.assertEqual(again['steps'], ['already_managed'])
        self.assertEqual(again['backup_id'], result['backup_id'])

    def test_failure_injection_rolls_back_write_and_reload(self):
        for fail_key, fail_value, expected in (
            ('uci', {'fail_cmds': ['commit']}, 'write'),
            ('init', {'reload_fail_once': True}, 'reload'),
        ):
            with self.subTest(fail_key=fail_key):
                self.setUp()
                original = self.dhcp.read_text()
                if fail_key == 'uci':
                    self.set_uci_fail(**fail_value)
                else:
                    self.set_init(**fail_value)
                result = self.call('dns.capture_and_apply()')
                self.assertFalse(result['ok'])
                self.assertEqual(result['error'], expected)
                self.assertTrue(result['rolled_back'])
                self.assertIn('rollback', result['steps'])
                self.assertIn('restored', result['steps'])
                self.assertEqual(self.dhcp.read_text(), original)
                self.assertIn('reload', self.init_log.read_text())
                self.assertFalse(self.dns_owned())
                self.assertFalse(self.tx_path().exists())
                self.assertFalse(self.call('dns.detect()')['external_changes'])

    def test_verification_failure_rolls_back(self):
        original = self.dhcp.read_text()
        self.set_probe(filtering=False)
        result = self.call('dns.capture_and_apply()')
        self.assertFalse(result['ok'])
        self.assertEqual(result['error'], 'verify')
        self.assertFalse(result['verified'])
        self.assertTrue(result['rolled_back'])
        self.assertIn('verify_failed', result['steps'])
        self.assertIn('rollback', result['steps'])
        self.assertIn('rollback_verified', result['steps'])
        self.assertEqual(self.dhcp.read_text(), original)
        self.assertFalse(self.dns_owned())
        self.assertFalse(self.tx_path().exists())
        self.assertTrue(self.backups())

        # Local/LAN failure is also a verification failure.
        self.set_probe(filtering=True, lan=False)
        result = self.call('dns.capture_and_apply()')
        self.assertFalse(result['ok'])
        self.assertEqual(result['error'], 'verify')
        self.assertFalse(result['verification']['lan_resolution'])
        self.assertEqual(self.dhcp.read_text(), original)

    def test_owned_reconfiguration_failure_restores_managed_dns_and_backup(self):
        cases = (
            ('write', lambda: self.set_uci_fail(fail_cmds=['commit']), 'write'),
            ('reload', lambda: self.set_init(reload_fail_once=True), 'reload'),
            ('verify', lambda: self.set_probe(filtering=False), 'verify'),
            ('ownership', lambda: self.write_json(self.root / 'own-fail.json', {'dns_owned': True}), 'ownership'),
        )
        for name, inject, expected in cases:
            with self.subTest(name=name):
                self.setUp()
                applied = self.call('dns.capture_and_apply()')
                self.assertTrue(applied['ok'], applied)
                original_backup = applied['backup_id']
                original_dhcp = self.dhcp.read_text()
                original_tx = self.read_json(self.tx_path())
                self.adguard.write_text(ADGUARD_DNS.replace('  port: 3053', '  port: 4053'))
                inject()
                result = self.call('dns.capture_and_apply()')
                self.assertFalse(result['ok'], result)
                self.assertEqual(result['error'], expected)
                self.assertTrue(result['rolled_back'])
                self.assertIn('safety', result['steps'])
                self.assertEqual(self.dhcp.read_text(), original_dhcp)
                self.assertTrue(self.dns_owned())
                tx = self.read_json(self.tx_path())
                self.assertEqual(tx['state'], 'applied')
                self.assertEqual(tx['backup_id'], original_backup)
                self.assertEqual(tx['applied_digest'], original_tx['applied_digest'])
                self.assertIn(original_backup, self.backups())
                self.assertGreater(len(self.backups()), 1)
                self.assertFalse(self.call('dns.detect()')['external_changes'])

    def test_owned_reconfiguration_keeps_original_removal_backup(self):
        original = self.dhcp.read_text()
        applied = self.call('dns.capture_and_apply()')
        self.assertTrue(applied['ok'], applied)
        original_backup = applied['backup_id']
        self.adguard.write_text(ADGUARD_DNS.replace('  port: 3053', '  port: 4053'))
        result = self.call('dns.capture_and_apply()')
        self.assertTrue(result['ok'], result)
        self.assertEqual(result['backup_id'], original_backup)
        self.assertIn('safety', result['steps'])
        self.assertIn("list server '127.0.0.1#4053'", self.dhcp.read_text())
        restored = self.call('dns.restore_prior({})')
        self.assertTrue(restored['ok'], restored)
        self.assertEqual(self.dhcp.read_text(), original)
        self.assertFalse(self.dns_owned())

    # --- restore, external changes, imported setups ----------------------

    def test_restore_prior_from_durable_backup(self):
        original = self.dhcp.read_text()
        applied = self.call('dns.capture_and_apply()')
        self.assertTrue(applied['ok'])
        backup_id = applied['backup_id']
        manifest = self.root / f'easywrt/backups/dns/{backup_id}/manifest.json'
        self.assertTrue(manifest.exists())
        file0 = self.root / f'easywrt/backups/dns/{backup_id}/file-0'
        self.assertEqual(file0.read_text(), original)

        plan = self.call('dns.plan_restore({})')
        self.assertTrue(plan['ok'], plan)
        self.assertTrue(plan['restore_available'])
        self.assertFalse(plan['external_changes'])
        self.assertFalse(plan['fallback_required'])
        self.assertIsNone(plan['reason'])

        restored = self.call('dns.restore_prior({})')
        self.assertTrue(restored['ok'], restored)
        self.assertTrue(restored['restored'])
        self.assertTrue(restored['verified'])
        self.assertFalse(restored['preserved_external'])
        self.assertEqual(self.dhcp.read_text(), original)
        self.assertFalse(self.dns_owned())
        self.assertEqual(self.read_json(self.tx_path())['state'], 'restored')
        # Recovery backups are retained.
        self.assertTrue(manifest.exists())
        self.assertEqual(self.call('dns.detect()')['servers'], [])

    def test_restore_verify_failure_restores_working_managed_dns(self):
        self.assertTrue(self.call('dns.capture_and_apply()')['ok'])
        managed = self.dhcp.read_text()
        self.set_probe(local=False)
        result = self.call('dns.restore_prior({})')
        self.assertFalse(result['ok'])
        self.assertEqual(result['error'], 'verify')
        self.assertFalse(result['restored'])
        self.assertEqual(self.dhcp.read_text(), managed)
        self.assertTrue(self.dns_owned())

    def test_external_changes_are_preserved_and_block_full_restore(self):
        self.assertTrue(self.call('dns.capture_and_apply()')['ok'])
        external = self.dhcp.read_text().replace("list server '127.0.0.1#3053'",
                                                 "list server '9.9.9.9'")
        external += "\nconfig host\n\toption name 'printer'\n\toption ip '192.168.1.20'\n"
        self.dhcp.write_text(external)

        d = self.call('dns.detect()')
        self.assertTrue(d['external_changes'])
        self.assertIn('external_changes', self.call('dns.plan_enable()')['blockers'])

        plan = self.call('dns.plan_restore({})')
        self.assertFalse(plan['ok'])
        self.assertTrue(plan['external_changes'])
        self.assertTrue(plan['restore_available'])
        self.assertTrue(plan['fallback_required'])
        self.assertIn('external_changes', plan['blockers'])
        self.assertIn('fallback_required', plan['blockers'])

        blocked = self.call('dns.restore_prior({})')
        self.assertFalse(blocked['ok'])
        self.assertEqual(blocked['error'], 'external_changes')
        self.assertFalse(blocked['preserved_external'])
        self.assertEqual(self.dhcp.read_text(), external)
        self.assertTrue(self.dns_owned())

        fallback = self.call('dns.restore_prior({fallback: true})')
        self.assertTrue(fallback['ok'], fallback)
        self.assertFalse(fallback['restored'])
        self.assertTrue(fallback['verified'])
        self.assertTrue(fallback['preserved_external'])
        self.assertEqual(self.dhcp.read_text(), external)
        self.assertFalse(self.dns_owned())
        tx = self.read_json(self.tx_path())
        self.assertEqual(tx['state'], 'released_external')
        self.assertIsNone(tx.get('backup_id'))

    def test_fallback_rejects_current_dns_pointing_to_adguard(self):
        original = self.dhcp.read_text().replace(
            "\toption port '53'\n",
            "\toption port '53'\n\tlist server '127.0.0.1#3053'\n")
        self.dhcp.write_text(original)
        plan = self.call('dns.plan_restore({fallback: true})')
        self.assertFalse(plan['ok'])
        self.assertTrue(plan['fallback_required'])
        self.assertIn('fallback_unverified', plan['blockers'])
        self.assertIn('fallback_points_to_adguard', plan['blockers'])
        result = self.call('dns.restore_prior({fallback: true})')
        self.assertFalse(result['ok'])
        self.assertEqual(result['error'], 'fallback_unverified')
        self.assertEqual(self.dhcp.read_text(), original)

        self.dhcp.write_text(CLEAN_DHCP)
        self.assertTrue(self.call('dns.capture_and_apply()')['ok'])
        self.dhcp.write_text(self.dhcp.read_text() +
                             "\nconfig host\n\toption name 'printer'\n\toption ip '192.168.1.20'\n")
        plan2 = self.call('dns.plan_restore({fallback: true})')
        self.assertFalse(plan2['ok'])
        self.assertIn('fallback_points_to_adguard', plan2['blockers'])
        blocked = self.call('dns.restore_prior({fallback: true})')
        self.assertFalse(blocked['ok'])
        self.assertEqual(blocked['error'], 'fallback_unverified')
        self.assertTrue(self.dns_owned())

        # Any AdGuard target among multiple servers still blocks fallback.
        self.dhcp.write_text(CLEAN_DHCP.replace(
            "\toption port '53'\n",
            "\toption port '53'\n\tlist server '9.9.9.9'\n\tlist server '127.0.0.1#3053'\n"))
        plan3 = self.call('dns.plan_restore({fallback: true})')
        self.assertFalse(plan3['ok'])
        self.assertIn('fallback_points_to_adguard', plan3['blockers'])

        # Bracketed IPv6 with #port must parse as loopback AdGuard, not a remote host.
        self.dhcp.write_text(CLEAN_DHCP.replace(
            "\toption port '53'\n",
            "\toption port '53'\n\tlist server '[::1]#3053'\n"))
        plan4 = self.call('dns.plan_restore({fallback: true})')
        self.assertFalse(plan4['ok'])
        self.assertIn('fallback_points_to_adguard', plan4['blockers'])

    def test_released_backup_is_not_reused_after_external_edit(self):
        applied = self.call('dns.capture_and_apply()')
        self.assertTrue(applied['ok'])
        restored = self.call('dns.restore_prior({})')
        self.assertTrue(restored['ok'], restored)
        self.assertFalse(self.dns_owned())
        tx = self.read_json(self.tx_path())
        self.assertEqual(tx['state'], 'restored')
        self.assertIsNone(tx.get('backup_id'))

        external = self.dhcp.read_text().replace(
            "\toption port '53'\n",
            "\toption port '53'\n\tlist server '9.9.9.9'\n")
        self.dhcp.write_text(external)
        plan = self.call('dns.plan_restore({})')
        self.assertFalse(plan['ok'])
        self.assertFalse(plan['restore_available'])
        self.assertTrue(plan['fallback_required'])
        self.assertIn('no_prior_dns', plan['blockers'])
        blocked = self.call('dns.restore_prior({})')
        self.assertFalse(blocked['ok'])
        self.assertEqual(blocked['error'], 'no_prior_dns')
        self.assertEqual(self.dhcp.read_text(), external)

        fallback = self.call('dns.restore_prior({fallback: true})')
        self.assertTrue(fallback['ok'], fallback)
        self.assertTrue(fallback['preserved_external'])
        self.assertEqual(self.dhcp.read_text(), external)
        self.assertIsNone(self.read_json(self.tx_path()).get('backup_id'))

    def test_resolution_verification_ignores_filtering(self):
        self.set_probe(filtering=False)
        result = self.call('dns.verify_resolution()')
        self.assertTrue(result['ok'])
        self.assertTrue(result['local_resolution'])
        self.assertTrue(result['lan_resolution'])
        self.set_probe(local=False)
        self.assertFalse(self.call('dns.verify_resolution()')['ok'])

    def test_imported_without_prior_dns_blocks_or_verifies_fallback(self):
        original = self.dhcp.read_text().replace(
            "\toption port '53'\n",
            "\toption port '53'\n\tlist server '9.9.9.9'\n")
        self.dhcp.write_text(original)
        self.assertFalse(self.tx_path().exists())

        plan = self.call('dns.plan_restore({})')
        self.assertFalse(plan['ok'])
        self.assertFalse(plan['restore_available'])
        self.assertTrue(plan['fallback_required'])
        self.assertIn('no_prior_dns', plan['blockers'])
        self.assertIn('fallback_required', plan['blockers'])

        blocked = self.call('dns.restore_prior({})')
        self.assertFalse(blocked['ok'])
        self.assertEqual(blocked['error'], 'no_prior_dns')
        self.assertEqual(self.dhcp.read_text(), original)

        fallback = self.call('dns.restore_prior({fallback: true})')
        self.assertTrue(fallback['ok'], fallback)
        self.assertFalse(fallback['restored'])
        self.assertTrue(fallback['preserved_external'])
        self.assertEqual(self.dhcp.read_text(), original)

        self.set_probe(local=False)
        bad = self.call('dns.restore_prior({fallback: true})')
        self.assertFalse(bad['ok'])
        self.assertEqual(bad['error'], 'fallback_unverified')
        self.assertEqual(self.dhcp.read_text(), original)

    def test_connect_only_disconnect_is_a_noop(self):
        original = self.dhcp.read_text()
        for options in ({'connect_only': True}, {'mode': 'connect-only'}, {'mode': 'connect_only'}):
            with self.subTest(options=options):
                plan = self.call('dns.plan_restore(' + json.dumps(options) + ')')
                self.assertTrue(plan['ok'])
                self.assertFalse(plan['fallback_required'])
                self.assertIsNone(plan['reason'])
                # Include stray path/command fields; they must be ignored.
                bad = dict(options)
                bad.update({'path': '/tmp/other', 'command': 'rm -rf /'})
                result = self.call('dns.restore_prior(' + json.dumps(bad) + ')')
                self.assertTrue(result['ok'])
                self.assertTrue(result['noop'])
                self.assertFalse(result['restored'])
                self.assertFalse(result['preserved_external'])
                self.assertEqual(self.dhcp.read_text(), original)
                self.assertFalse(self.probe_log.exists())
                self.assertFalse(self.uci_log.exists())
                self.assertFalse(self.init_log.exists())

    def test_corrupt_backup_blocks_restore_and_keeps_current_dns(self):
        applied = self.call('dns.capture_and_apply()')
        self.assertTrue(applied['ok'])
        backup_id = applied['backup_id']
        managed = self.dhcp.read_text()
        file0 = self.root / f'easywrt/backups/dns/{backup_id}/file-0'
        file0.write_text(file0.read_text() + '# corrupt\n')
        plan = self.call('dns.plan_restore({})')
        self.assertFalse(plan['restore_available'])
        self.assertTrue(plan['fallback_required'])
        self.assertFalse(plan['ok'])
        result = self.call('dns.restore_prior({})')
        self.assertFalse(result['ok'])
        self.assertEqual(self.dhcp.read_text(), managed)

    def test_fixed_paths_and_commands_only(self):
        source = MODULE.read_text()
        for literal in ("'/etc/config/dhcp'", "'/etc/adguardhome/adguardhome.yaml'",
                        "'/sbin/uci'", "'/etc/init.d/dnsmasq'",
                        "'/usr/libexec/easywrt-dns-probe'", "from 'cortex.service_ownership'"):
            self.assertIn(literal, source)
        self.assertNotIn('options.path', source)
        self.assertNotIn('options.command', source)
        self.assertNotIn('eval(', source)
        helper = PROBE_HELPER.read_text()
        self.assertNotIn('"$3"', helper)
        subprocess.run(['sh', '-n', str(PROBE_HELPER)], check=True)


    def test_ownership_write_failure_during_apply_rolls_back_dns(self):
        original = self.dhcp.read_text()
        self.write_json(self.root / 'own-fail.json', {'dns_owned': True})
        result = self.call('dns.capture_and_apply()')
        self.assertFalse(result['ok'])
        self.assertEqual(result['error'], 'ownership')
        self.assertTrue(result['rolled_back'])
        self.assertEqual(self.dhcp.read_text(), original)
        self.assertFalse(self.dns_owned())
        self.assertFalse(self.tx_path().exists())
        self.assertIn('reload', self.init_log.read_text())

    def test_restore_ownership_clear_failure_restores_managed_dns(self):
        applied = self.call('dns.capture_and_apply()')
        self.assertTrue(applied['ok'])
        managed = self.dhcp.read_text()
        self.write_json(self.root / 'own-fail.json', {'dns_owned': False})
        result = self.call('dns.restore_prior({})')
        self.assertFalse(result['ok'])
        self.assertEqual(result['error'], 'ownership')
        self.assertFalse(result['restored'])
        self.assertEqual(self.dhcp.read_text(), managed)
        self.assertTrue(self.dns_owned())
        self.assertIn('reload', self.init_log.read_text())

    def test_restore_snapshot_failure_propagates_partial_and_recovery(self):
        applied = self.call('dns.capture_and_apply()')
        self.assertTrue(applied['ok'])
        backup_id = applied['backup_id']
        recovery = [{'target': str(self.dhcp), 'backup': str(self.dhcp) + '.old'}]
        path = self.lib / 'service_ownership.uc'
        src = path.read_text()
        needle = 'export function restore_snapshot(name, id) {\n'
        inject = (needle + '\tif (id == ' + json.dumps(backup_id) + ') return ' +
                  json.dumps({'ok': False, 'error': 'write', 'partial': True,
                              'recovery': recovery}) + ';\n')
        self.assertIn(needle, src)
        path.write_text(src.replace(needle, inject, 1))

        result = self.call('dns.restore_prior({})')
        self.assertFalse(result['ok'])
        self.assertEqual(result['error'], 'restore')
        self.assertTrue(result['partial'])
        self.assertEqual(result['recovery'], recovery)
        self.assertTrue(self.dns_owned())

    def test_restore_recovery_snapshot_failure_is_partial(self):
        applied = self.call('dns.capture_and_apply()')
        self.assertTrue(applied['ok'])
        recovery = [{'target': str(self.dhcp), 'backup': str(self.dhcp) + '.old'}]
        path = self.lib / 'service_ownership.uc'
        src = path.read_text()
        needle = 'export function restore_snapshot(name, id) {\n'
        inject = ('let __restore_calls = 0;\n' + needle +
                  '\t__restore_calls++;\n\tif (__restore_calls > 1) return ' +
                  json.dumps({'ok': False, 'error': 'write', 'partial': True,
                              'recovery': recovery}) + ';\n')
        self.assertIn(needle, src)
        path.write_text(src.replace(needle, inject, 1))
        self.set_probe(local=False)

        result = self.call('dns.restore_prior({})')
        self.assertFalse(result['ok'])
        self.assertEqual(result['error'], 'verify')
        self.assertTrue(result['partial'])
        self.assertEqual(result['recovery'], recovery)
        self.assertIn('could not be fully restored', result['reason'])
        self.assertGreaterEqual(self.init_log.read_text().count('reload'), 2)

    def test_restore_recovery_reload_failure_is_partial(self):
        applied = self.call('dns.capture_and_apply()')
        self.assertTrue(applied['ok'])
        managed = self.dhcp.read_text()
        self.set_init(reload_fail_times=2)

        result = self.call('dns.restore_prior({})')
        self.assertFalse(result['ok'])
        self.assertEqual(result['error'], 'reload')
        self.assertTrue(result['partial'])
        self.assertIn('reload', json.dumps(result['recovery']))
        self.assertEqual(self.dhcp.read_text(), managed)
        self.assertTrue(self.dns_owned())

    def test_fallback_ownership_clear_failure_is_not_success(self):
        self.assertTrue(self.call('dns.capture_and_apply()')['ok'])
        external = self.dhcp.read_text().replace("list server '127.0.0.1#3053'",
                                                 "list server '9.9.9.9'")
        self.dhcp.write_text(external)
        self.write_json(self.root / 'own-fail.json', {'dns_owned': False})
        result = self.call('dns.restore_prior({fallback: true})')
        self.assertFalse(result['ok'])
        self.assertEqual(result['error'], 'ownership')
        self.assertTrue(result['preserved_external'])
        self.assertEqual(self.dhcp.read_text(), external)
        self.assertTrue(self.dns_owned())


FAKE_NSLOOKUP = r"""#!__PYTHON__
import json, sys
args = sys.argv[1:]
with open(__LOG__, 'a') as f:
    f.write(' '.join(args) + '\n')
try:
    state = json.load(open(__STATE__))
except Exception:
    state = {}
entry = state.get(' '.join(args[:2])) or state.get('*')
if entry is None:
    sys.stderr.write('unexpected nslookup: ' + ' '.join(args[:2]) + '\n')
    sys.exit(2)
if entry.get('out'):
    sys.stdout.write(entry['out'])
sys.exit(int(entry.get('rc', 0)))
"""

FAKE_UCI = r"""#!__PYTHON__
import json, sys
args = sys.argv[1:]
if args and args[0] == '-q':
    args = args[1:]
with open(__LOG__, 'a') as f:
    f.write(' '.join(args) + '\n')
try:
    state = json.load(open(__STATE__))
except Exception:
    state = {}
entry = state.get(' '.join(args)) or state.get('*') or {'rc': 1, 'out': ''}
if entry.get('out'):
    sys.stdout.write(entry['out'])
sys.exit(int(entry.get('rc', 0)))
"""

FAKE_IP = r"""#!__PYTHON__
import json, sys
args = sys.argv[1:]
with open(__LOG__, 'a') as f:
    f.write(' '.join(args) + '\n')
try:
    state = json.load(open(__STATE__))
except Exception:
    state = {}
entry = state.get(' '.join(args)) or state.get('*') or {'rc': 0, 'out': ''}
if entry.get('out'):
    sys.stdout.write(entry['out'])
sys.exit(int(entry.get('rc', 0)))
"""


class DnsProbeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='easywrt-dns-probe-')
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.ns_state = self.root / 'nslookup.json'
        self.ns_log = self.root / 'nslookup.log'
        self.uci_state = self.root / 'uci.json'
        self.uci_log = self.root / 'uci.log'
        self.ip_state = self.root / 'ip.json'
        self.ip_log = self.root / 'ip.log'
        self.cfg = self.root / 'adguardhome.yaml'
        self.write_json(self.ns_state, {})
        self.write_json(self.uci_state, {})
        self.write_json(self.ip_state, {})
        self.executable(self.bin / 'nslookup', FAKE_NSLOOKUP
                        .replace('__PYTHON__', sys.executable)
                        .replace('__STATE__', repr(str(self.ns_state)))
                        .replace('__LOG__', repr(str(self.ns_log))))
        self.executable(self.bin / 'uci', FAKE_UCI
                        .replace('__PYTHON__', sys.executable)
                        .replace('__STATE__', repr(str(self.uci_state)))
                        .replace('__LOG__', repr(str(self.uci_log))))
        self.executable(self.bin / 'ip', FAKE_IP
                        .replace('__PYTHON__', sys.executable)
                        .replace('__STATE__', repr(str(self.ip_state)))
                        .replace('__LOG__', repr(str(self.ip_log))))
        src = PROBE_HELPER.read_text().replace(
            'ADGUARD_CONFIG=/etc/adguardhome/adguardhome.yaml',
            f'ADGUARD_CONFIG={self.cfg}')
        self.probe = self.root / 'probe'
        self.probe.write_text(src)
        self.probe.chmod(0o755)

    def executable(self, path, text):
        path.write_text(text)
        path.chmod(0o755)

    def write_json(self, path, data):
        path.write_text(json.dumps(data))

    def read_json(self, path):
        return json.loads(path.read_text())

    def set_nslookup(self, host, server, out, rc=0):
        state = self.read_json(self.ns_state)
        state[f'{host} {server}'] = {'out': out, 'rc': rc}
        self.write_json(self.ns_state, state)

    def set_uci(self, out, rc=0):
        self.write_json(self.uci_state, {'get network.lan.ipaddr': {'out': out, 'rc': rc}})

    def set_ip(self, out, rc=0):
        self.write_json(self.ip_state, {'-4 addr show dev br-lan': {'out': out, 'rc': rc}})

    def run_probe(self, action):
        env = os.environ.copy()
        env['PATH'] = str(self.bin) + ':' + env.get('PATH', '')
        return subprocess.run([str(self.probe), action], capture_output=True, text=True,
                              timeout=10, env=env)

    @staticmethod
    def busybox_answer(server, host, addresses):
        lines = [f'Server:    {server}', f'Address 1: {server} localhost', '',
                 f'Name:      {host}']
        for i, address in enumerate(addresses, 1):
            lines.append(f'Address {i}: {address}')
        return '\n'.join(lines) + '\n'

    @staticmethod
    def busybox_nodata(server, host='example.com'):
        return (f'Server:    {server}\nAddress 1: {server} localhost\n\n'
                f'Name:      {host}\n')

    def test_local_requires_answer_not_server_header(self):
        self.set_nslookup('example.com', '127.0.0.1', self.busybox_nodata('127.0.0.1'))
        self.assertNotEqual(self.run_probe('local').returncode, 0)

        # BusyBox can exit 0 with only the server Address header and no answer.
        self.set_nslookup('example.com', '127.0.0.1',
                          'Server:    127.0.0.1\nAddress 1: 127.0.0.1 localhost\n', 0)
        self.assertNotEqual(self.run_probe('local').returncode, 0)

        self.set_nslookup('example.com', '127.0.0.1',
                          self.busybox_answer('127.0.0.1', 'example.com', ['93.184.216.34']))
        self.assertEqual(self.run_probe('local').returncode, 0)
        self.assertIn('example.com 127.0.0.1', self.ns_log.read_text())
        self.assertNotIn('localhost', self.ns_log.read_text())

        # Sinkhole answers and negative replies do not prove upstream resolution.
        for out in (
            self.busybox_answer('127.0.0.1', 'example.com', ['0.0.0.0']),
            self.busybox_answer('127.0.0.1', 'example.com', ['127.0.0.1']),
            'Server:    127.0.0.1\nAddress 1: 127.0.0.1 localhost\n\n'
            "** server can't find example.com: NXDOMAIN\n",
        ):
            with self.subTest(out=out):
                self.set_nslookup('example.com', '127.0.0.1', out, 0)
                self.assertNotEqual(self.run_probe('local').returncode, 0)

    def test_lan_uses_one_valid_address_from_uci_list(self):
        self.set_nslookup('example.com', '192.168.1.1',
                          self.busybox_answer('192.168.1.1', 'example.com', ['93.184.216.34']))
        for value in ('192.168.1.1/24 192.168.8.1/24',
                      '192.168.1.1/24\n192.168.8.1/24',
                      '192.168.1.1 192.168.8.1'):
            with self.subTest(value=value):
                self.set_uci(value)
                self.ns_log.unlink(missing_ok=True)
                self.assertEqual(self.run_probe('lan').returncode, 0)
                self.assertEqual(self.ns_log.read_text().splitlines(), ['example.com 192.168.1.1'])

        # Skip invalid entries before selecting the valid address.
        self.set_uci('not-an-ip/24 10.0.0.1/24')
        self.set_nslookup('example.com', '10.0.0.1',
                          self.busybox_answer('10.0.0.1', 'example.com', ['93.184.216.34']))
        self.ns_log.unlink(missing_ok=True)
        self.assertEqual(self.run_probe('lan').returncode, 0)
        self.assertEqual(self.ns_log.read_text().splitlines(), ['example.com 10.0.0.1'])

        # Fall back to br-lan when UCI has no usable address.
        self.set_uci('', 1)
        self.set_ip('    inet 192.168.50.1/24 brd 192.168.50.255 scope global br-lan\n')
        self.set_nslookup('example.com', '192.168.50.1',
                          self.busybox_answer('192.168.50.1', 'example.com', ['93.184.216.34']))
        self.ns_log.unlink(missing_ok=True)
        self.assertEqual(self.run_probe('lan').returncode, 0)
        self.assertEqual(self.ns_log.read_text().splitlines(), ['example.com 192.168.50.1'])

    def test_filtering_accepts_supported_blocking_and_rejects_non_blocked(self):
        control = self.busybox_answer('127.0.0.1', 'example.com', ['93.184.216.34'])
        self.set_nslookup('example.com', '127.0.0.1', control)
        self.set_uci('192.168.1.1/24')

        for address in ('0.0.0.0', '127.0.0.1', '::', '::1'):
            with self.subTest(address=address):
                self.set_nslookup('ads.doubleclick.net', '127.0.0.1',
                                  self.busybox_answer('127.0.0.1', 'ads.doubleclick.net', [address]))
                self.assertEqual(self.run_probe('filtering').returncode, 0)

        nxdomain = ('Server:    127.0.0.1\nAddress 1: 127.0.0.1 localhost\n\n'
                    "** server can't find ads.doubleclick.net: NXDOMAIN\n")
        for rc in (0, 1):
            with self.subTest(nxdomain_rc=rc):
                self.set_nslookup('ads.doubleclick.net', '127.0.0.1', nxdomain, rc)
                self.assertEqual(self.run_probe('filtering').returncode, 0)

        self.cfg.write_text('filtering:\n  blocking_mode: custom_ip\n'
                            "  blocking_ipv4: '192.0.2.10'\n"
                            '  blocking_ipv6: "2001:db8::10"\n')
        for address in ('192.0.2.10', '2001:db8::10'):
            with self.subTest(custom_address=address):
                self.set_nslookup('ads.doubleclick.net', '127.0.0.1',
                                  self.busybox_answer('127.0.0.1', 'ads.doubleclick.net', [address]))
                self.assertEqual(self.run_probe('filtering').returncode, 0)

        # A mixed reply with a public address must fail even if NXDOMAIN is present.
        self.set_nslookup('ads.doubleclick.net', '127.0.0.1',
                          self.busybox_answer('127.0.0.1', 'ads.doubleclick.net',
                                              ['0.0.0.0', '142.250.72.14']) +
                          "** server can't find ads.doubleclick.net: NXDOMAIN\n")
        self.assertNotEqual(self.run_probe('filtering').returncode, 0)

        # Non-blocked replies, NODATA, and broken upstream are not filtering.
        self.set_nslookup('ads.doubleclick.net', '127.0.0.1',
                          self.busybox_answer('127.0.0.1', 'ads.doubleclick.net', ['142.250.72.14']))
        self.assertNotEqual(self.run_probe('filtering').returncode, 0)

        self.set_nslookup('ads.doubleclick.net', '127.0.0.1',
                          self.busybox_nodata('127.0.0.1', 'ads.doubleclick.net'))
        self.assertNotEqual(self.run_probe('filtering').returncode, 0)

        self.set_nslookup('example.com', '127.0.0.1', self.busybox_nodata('127.0.0.1'))
        self.set_nslookup('ads.doubleclick.net', '127.0.0.1', nxdomain)
        self.assertNotEqual(self.run_probe('filtering').returncode, 0)

if __name__ == '__main__':
    unittest.main()
