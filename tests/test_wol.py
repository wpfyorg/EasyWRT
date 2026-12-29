"""Unit tests for Wake-on-LAN helper (cortex/wol.uc), easywrt RPCs, and ACL split."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
SHARE = OVERLAY / 'usr/share'
WOL_MOD = SHARE / 'ucode/cortex/wol.uc'
EASYWRT_RPC = SHARE / 'rpcd/ucode/easywrt.uc'
CORE_ACL = SHARE / 'rpcd/acl.d/luci-app-cortex.json'


def discover_bins():
    found = []
    seen = set()
    candidates = sorted((ROOT / '.work').glob('ctest*/ucode'))
    candidates.append(ROOT / '.work/ucode-src/build/ucode')
    env_ucode = os.environ.get('UCODE')
    if env_ucode:
        candidates.append(Path(env_ucode))
    which_ucode = shutil.which('ucode')
    if which_ucode:
        candidates.append(Path(which_ucode))
    for p in candidates:
        try:
            resolved = p.resolve()
        except OSError:
            continue
        if p.is_file() and (p.parent / 'fs.so').is_file() and resolved not in seen:
            seen.add(resolved)
            found.append(p)
    return found


BINS = discover_bins()


class WolAclAndSyntaxTest(unittest.TestCase):
    def test_acl_read_write_split(self):
        acl = json.loads(CORE_ACL.read_text())['luci-app-cortex']
        read_easywrt = acl['read']['ubus']['easywrt']
        write_easywrt = acl['write']['ubus']['easywrt']
        self.assertIn('wol_status', read_easywrt)
        self.assertNotIn('wake', read_easywrt)
        self.assertNotIn('wake', sum(acl['read']['ubus'].values(), []))
        self.assertIn('wake', write_easywrt)
        self.assertNotIn('wol_status', write_easywrt)

    def test_openwrt_24_10_export_function_semicolons(self):
        src = WOL_MOD.read_text()
        # Verify every export function block terminates with '};' at column 0.
        exports = list(re.finditer(r'^export function [a-zA-Z0-9_]+\([^)]*\) \{', src, re.M))
        self.assertGreaterEqual(len(exports), 4)
        for m in exports:
            end = re.search(r'^\}(;?)', src[m.end():], re.M)
            self.assertIsNotNone(end, f'Missing closing brace for {m.group(0)}')
            self.assertEqual(end.group(1), ';', f'Missing trailing semicolon on {m.group(0)}')


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class WolUcodeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name).resolve()
        self.sys_net = self.base / 'sys/class/net'
        self.sys_net.mkdir(parents=True)
        # Mimic Linux /sys/class/net/br-lan being a symlink to a virtual net dir.
        virtual_br_lan = self.base / 'sys/devices/virtual/net/br-lan'
        virtual_br_lan.mkdir(parents=True)
        (self.sys_net / 'br-lan').symlink_to(virtual_br_lan)
        for iface in (
            'br-iot', 'br-home', 'br-lan.20', 'br-wan', 'br-unknown',
            'lo', 'wan', 'wan2', 'eth0', 'eth0.20', 'eth1', 'eth2',
            'usb0', 'pon0.100', 'pppoe-wan', 'pppoe-isp', 'phy0-sta0',
            'phy0-ap0', 'ap0-lan', 'wg0', 'tailscale0',
        ):
            (self.sys_net / iface).mkdir(parents=True)
        self.bin_dir = self.base / 'bin'
        self.bin_dir.mkdir()
        self.argv_log = self.base / 'argv.log'

    def make_etherwake(self, name='etherwake', exit_code=0, executable=True):
        path = self.bin_dir / name
        path.write_text(
            '#!/bin/sh\n'
            f'printf "%s\\n" "$@" > "{self.argv_log}"\n'
            f'exit {exit_code}\n'
        )
        path.chmod(0o755 if executable else 0o644)
        return path

    def run_ucode(self, exe, body, extra_lib=None):
        script = self.base / 'run.uc'
        script.write_text(body)
        cmd = [
            str(exe),
            '-L', str(exe.parent / '*.so'),
            '-L', str(SHARE / 'ucode/*.uc'),
        ]
        if extra_lib:
            cmd.extend(['-L', str(extra_lib / '*.uc')])
        cmd.append(str(script))
        out = subprocess.check_output(cmd, timeout=15)
        return json.loads(out)

    def test_status_missing_present_non_executable_dir_and_symlinks(self):
        missing = self.bin_dir / 'absent-etherwake'
        non_exec = self.make_etherwake('etherwake-noexec', executable=False)
        present = self.make_etherwake('etherwake-sbin', executable=True)
        dir_bin = self.bin_dir / 'etherwake-dir'
        dir_bin.mkdir()
        dir_bin.chmod(0o755)
        sym_dir = self.bin_dir / 'etherwake-symdir'
        sym_dir.symlink_to(dir_bin)
        sym_bin = self.bin_dir / 'etherwake-symbin'
        sym_bin.symlink_to(present)
        broken_sym = self.bin_dir / 'etherwake-broken'
        broken_sym.symlink_to(missing)

        for exe in BINS:
            with self.subTest(exe=exe):
                res = self.run_ucode(exe, f"""
import * as wol from 'cortex.wol';
print(sprintf('%J', {{
    missing: wol.status({{ bins: [ {json.dumps(str(missing))} ] }}),
    wake_missing: wol.wake({{ mac: '02:aa:bb:cc:dd:ee', iface: 'br-lan' }}, {{
        bins: [ {json.dumps(str(missing))} ],
        sys_net: {json.dumps(str(self.sys_net))}
    }})
}}));
""")
                self.assertEqual(res['missing'], {'available': False})
                self.assertFalse(res['wake_missing']['ok'])
                self.assertIn('not installed', res['wake_missing']['error'])

                res2 = self.run_ucode(exe, f"""
import * as wol from 'cortex.wol';
print(sprintf('%J', {{
    non_exec: wol.status({{ bins: [ {json.dumps(str(non_exec))} ] }}),
    dir_bin: wol.status({{ bins: [ {json.dumps(str(dir_bin))} ] }}),
    sym_dir: wol.status({{ bins: [ {json.dumps(str(sym_dir))} ] }}),
    broken_sym: wol.status({{ bins: [ {json.dumps(str(broken_sym))} ] }}),
    sym_bin: wol.status({{ bins: [ {json.dumps(str(sym_bin))} ] }}),
    fallback_sbin: wol.status({{ bins: [ {json.dumps(str(missing))}, {json.dumps(str(present))} ] }}),
    found: wol.find_binary({{ bins: [ {json.dumps(str(dir_bin))}, {json.dumps(str(sym_bin))} ] }})
}}));
""")
                self.assertEqual(res2['non_exec'], {'available': False})
                self.assertEqual(res2['dir_bin'], {'available': False})
                self.assertEqual(res2['sym_dir'], {'available': False})
                self.assertEqual(res2['broken_sym'], {'available': False})
                self.assertEqual(res2['sym_bin'], {'available': True})
                self.assertEqual(res2['fallback_sbin'], {'available': True})
                self.assertEqual(res2['found'], str(sym_bin))

    def test_valid_unicast_mac_and_argv_execution(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                if self.argv_log.exists():
                    self.argv_log.unlink()
                ew = self.make_etherwake('etherwake-ok', exit_code=0)
                res = self.run_ucode(exe, f"""
import * as wol from 'cortex.wol';
const uci = {{
    foreach: function(conf, sec_type, cb) {{
        if (conf == 'network' && sec_type == 'interface') {{
            cb({{ '.name': 'lan', device: 'br-home', proto: 'static' }});
            cb({{ '.name': 'lan6', device: '@lan', proto: 'dhcpv6' }});
            cb({{ '.name': 'iot', device: 'br-iot', proto: 'static' }});
            cb({{ '.name': 'vlan20', device: 'br-lan.20', proto: 'static' }});
            cb({{ '.name': 'wan', device: 'eth1', proto: 'dhcp' }});
        }}
        if (conf == 'firewall' && sec_type == 'zone') {{
            cb({{ name: 'wan', network: [ 'wan' ], masq: '1' }});
        }}
    }},
    get_all: function() {{ return null; }}
}};
const opts = {{ bins: [ {json.dumps(str(ew))} ], sys_net: {json.dumps(str(self.sys_net))}, uci }};
const explicit = wol.wake({{ mac: 'AA:BB:CC:DD:EE:FF', iface: 'br-iot' }}, opts);
const vlan = wol.wake({{ mac: '02:22:33:44:55:66', iface: 'br-lan.20' }}, opts);
print(sprintf('%J', {{ explicit, vlan }}));
""")
                self.assertEqual(res['explicit'], {
                    'ok': True,
                    'mac': 'aa:bb:cc:dd:ee:ff',
                    'iface': 'br-iot',
                })
                self.assertEqual(res['vlan'], {
                    'ok': True,
                    'mac': '02:22:33:44:55:66',
                    'iface': 'br-lan.20',
                })
                self.assertEqual(self.argv_log.read_text().splitlines(),
                                 ['-i', 'br-lan.20', '02:22:33:44:55:66'])

                # Default interface from UCI network.lan.device when omitted (and lan6=@lan doesn't poison it)
                self.argv_log.unlink()
                res_default = self.run_ucode(exe, f"""
import * as wol from 'cortex.wol';
const uci = {{
    foreach: function(conf, sec_type, cb) {{
        if (conf == 'network' && sec_type == 'interface') {{
            cb({{ '.name': 'lan', device: 'br-home', proto: 'static' }});
            cb({{ '.name': 'lan6', device: '@lan', proto: 'dhcpv6' }});
        }}
    }},
    get_all: function() {{ return null; }}
}};
const opts = {{ bins: [ {json.dumps(str(ew))} ], sys_net: {json.dumps(str(self.sys_net))}, uci }};
print(sprintf('%J', wol.wake({{ mac: '02:11:22:33:44:55', iface: '' }}, opts)));
""")
                self.assertEqual(res_default, {
                    'ok': True,
                    'mac': '02:11:22:33:44:55',
                    'iface': 'br-home',
                })
                self.assertEqual(self.argv_log.read_text().splitlines(),
                                 ['-i', 'br-home', '02:11:22:33:44:55'])

                # Legacy type='bridge' interface resolves to br-lan
                res_legacy = self.run_ucode(exe, f"""
import * as wol from 'cortex.wol';
const uci = {{
    foreach: function(conf, sec_type, cb) {{
        if (conf == 'network' && sec_type == 'interface')
            cb({{ '.name': 'lan', type: 'bridge', ifname: 'eth0.1', proto: 'static' }});
    }},
    get_all: function() {{ return null; }}
}};
const opts = {{
    bins: [ {json.dumps(str(ew))} ],
    sys_net: {json.dumps(str(self.sys_net))},
    uci,
    system: function() {{ return 0; }}
}};
print(sprintf('%J', wol.wake({{ mac: '02:11:22:33:44:55' }}, opts)));
""")
                self.assertEqual(res_legacy, {
                    'ok': True,
                    'mac': '02:11:22:33:44:55',
                    'iface': 'br-lan',
                })

                # Fallback to br-lan (symlink in /sys/class/net) when UCI has no lan device
                res_fallback = self.run_ucode(exe, f"""
import * as wol from 'cortex.wol';
const uci = {{ foreach: function() {{}}, get_all: function() {{ return null; }} }};
const calls = [];
const opts = {{
    bins: [ {json.dumps(str(ew))} ],
    sys_net: {json.dumps(str(self.sys_net))},
    uci,
    system: function(argv) {{ push(calls, argv); return 0; }}
}};
const out = wol.wake({{ mac: '02:11:22:33:44:55' }}, opts);
print(sprintf('%J', {{ out, calls }}));
""")
                self.assertEqual(res_fallback['out'], {
                    'ok': True,
                    'mac': '02:11:22:33:44:55',
                    'iface': 'br-lan',
                })
                self.assertEqual(res_fallback['calls'],
                                 [[str(ew), '-i', 'br-lan', '02:11:22:33:44:55']])

    def test_default_follows_only_lan_aliases(self):
        for exe in BINS:
            result = self.run_ucode(exe, """
import * as wol from 'cortex.wol';
function resolve(device) {
    const uci = { foreach: (cfg, kind, cb) => {
        if (kind != 'interface') return;
        cb({ '.name': 'lan', device: '@inside', proto: 'static' });
        cb({ '.name': 'inside', device, proto: 'static' });
        cb({ '.name': 'home', device: 'br-home', proto: 'static' });
        cb({ '.name': 'wan', device: 'eth1', proto: 'dhcp' });
    } };
    return wol.resolve_iface('', { uci, stat: () => ({ type: 'directory' }) });
}
print(sprintf('%J', [ resolve('@home'), resolve('@lan'), resolve('@wan') ]));
""")
            self.assertEqual(result[0], {'ok': True, 'iface': 'br-home'})
            self.assertFalse(result[1]['ok'])
            self.assertFalse(result[2]['ok'])

    def test_rejects_invalid_zero_broadcast_multicast_and_nul_macs(self):
        bad_macs = [
            '',
            '00:00:00:00:00:00',
            'ff:ff:ff:ff:ff:ff',
            'FF:FF:FF:FF:FF:FF',
            '01:00:5e:00:00:01',
            '33:33:00:00:00:01',
            '03:aa:bb:cc:dd:ee',
            'aa-bb-cc-dd-ee-ff',
            'aa:bb:cc:dd:ee',
            'aa:bb:cc:dd:ee:gg',
            '02:aa:bb:cc:dd:ee;id',
            ' 02:aa:bb:cc:dd:ee ',
            '02:aa:bb:cc:dd:ee\n',
            '02:aa:bb:cc:dd:ee\x00x',
        ]
        for exe in BINS:
            with self.subTest(exe=exe):
                ew = self.make_etherwake('etherwake-mac')
                res = self.run_ucode(exe, f"""
import * as wol from 'cortex.wol';
let invoked = 0;
const opts = {{
    bins: [ {json.dumps(str(ew))} ],
    sys_net: {json.dumps(str(self.sys_net))},
    uci: {{ foreach: function() {{}}, get_all: function() {{ return null; }} }},
    system: function() {{ invoked++; return 0; }}
}};
const bad = {json.dumps(bad_macs)};
const results = map(bad, (m) => wol.wake({{ mac: m, iface: 'br-lan' }}, opts));
const non_str = wol.wake({{ mac: 12345, iface: 'br-lan' }}, opts);
print(sprintf('%J', {{ results, non_str, invoked }}));
""")
                self.assertEqual(res['invoked'], 0)
                self.assertFalse(res['non_str']['ok'])
                for mac, r in zip(bad_macs, res['results']):
                    self.assertFalse(r['ok'], f'Expected rejection for MAC {mac!r}')

    def test_rejects_lo_all_wan_topologies_unconfigured_and_injection_interfaces(self):
        bad_ifaces = [
            'lo',
            'LO',
            'wan',
            'wan2',
            'eth1',
            'eth0.20',
            'eth0',
            'eth2',
            'usb0',
            'pon0.100',
            'br-wan',
            'pppoe-wan',
            'pppoe-isp',
            'phy0-sta0',
            'phy0-ap0',
            'ap0-lan',
            'wg0',
            'tailscale0',
            'br-unknown',
            'br-missing',
            'br-lan;id',
            '$(id)',
            '`id`',
            '../etc',
            '..',
            '.',
            '.br-lan',
            '-b',
            '-i',
            'br..lan',
            'a' * 16,
            'br-lan\nid',
            'br-lan\n',
            'br-lan\x00x',
            'br-lan eth0',
        ]
        for exe in BINS:
            with self.subTest(exe=exe):
                ew = self.make_etherwake('etherwake-if')
                # Deliberately omit firewall config (throws) to verify network-only
                # WAN classification + strict LAN allowlist still reject every WAN/non-LAN iface.
                res = self.run_ucode(exe, f"""
import * as wol from 'cortex.wol';
let invoked = 0;
const uci = {{
    foreach: function(conf, sec_type, cb) {{
        if (conf == 'firewall')
            die('firewall absent');
        if (conf == 'network' && sec_type == 'device') {{
            cb({{ name: 'br-wan', type: 'bridge', ports: [ 'eth1', 'pon0.100' ] }});
            cb({{ name: 'eth0.20', type: '8021q', ifname: 'eth0', vid: '20' }});
        }}
        if (conf == 'network' && sec_type == 'interface') {{
            cb({{ '.name': 'lan', device: 'br-lan', proto: 'static' }});
            cb({{ '.name': 'wan', device: 'br-wan', proto: 'none' }});
            cb({{ '.name': 'wan2', device: 'eth0.20', proto: 'dhcp' }});
            cb({{ '.name': 'wan6', device: '@wan2', proto: 'dhcpv6' }});
            cb({{ '.name': 'isp', device: 'eth0.20', proto: 'pppoe' }});
            cb({{ '.name': 'wwan', proto: 'dhcp' }});
            cb({{ '.name': 'lte_uplink', device: 'usb0', proto: 'qmi' }});
            cb({{ '.name': 'static_wan', device: 'eth2', proto: 'static', gateway: '203.0.113.1' }});
            cb({{ '.name': 'wg_vpn', device: 'wg0', proto: 'wireguard' }});
        }}
    }},
    get_all: function() {{ return null; }}
}};
const opts = {{
    bins: [ {json.dumps(str(ew))} ],
    sys_net: {json.dumps(str(self.sys_net))},
    uci,
    system: function() {{ invoked++; return 0; }}
}};
const bad = {json.dumps(bad_ifaces)};
const results = map(bad, (iface) => wol.wake({{ mac: '02:aa:bb:cc:dd:ee', iface }}, opts));
const ok_lan = wol.wake({{ mac: '02:aa:bb:cc:dd:ee', iface: 'br-lan' }}, opts);
print(sprintf('%J', {{ results, ok_lan, invoked }}));
""")
                self.assertEqual(res['invoked'], 1)
                self.assertTrue(res['ok_lan']['ok'])
                for iface, r in zip(bad_ifaces, res['results']):
                    self.assertFalse(r['ok'], f'Expected rejection for iface {iface!r}')

    def test_uci_failure_fails_closed_to_br_lan_only(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                ew = self.make_etherwake('etherwake-nouci')
                res = self.run_ucode(exe, f"""
import * as wol from 'cortex.wol';
let invoked = 0;
const bad_uci = {{
    foreach: function() {{ die('uci unavailable'); }},
    get_all: function() {{ die('uci unavailable'); }}
}};
const opts = {{
    bins: [ {json.dumps(str(ew))} ],
    sys_net: {json.dumps(str(self.sys_net))},
    uci: bad_uci,
    system: function() {{ invoked++; return 0; }}
}};
const denied = map([ 'eth1', 'eth0.20', 'phy0-sta0', 'usb0', 'br-wan', 'br-iot', 'wg0' ],
    (iface) => wol.wake({{ mac: '02:aa:bb:cc:dd:ee', iface }}, opts));
const allowed_default = wol.wake({{ mac: '02:aa:bb:cc:dd:ee' }}, opts);
const allowed_explicit = wol.wake({{ mac: '02:aa:bb:cc:dd:ee', iface: 'br-lan' }}, opts);
print(sprintf('%J', {{ denied, allowed_default, allowed_explicit, invoked }}));
""")
                for r in res['denied']:
                    self.assertFalse(r['ok'])
                self.assertEqual(res['allowed_default'], {
                    'ok': True, 'mac': '02:aa:bb:cc:dd:ee', 'iface': 'br-lan',
                })
                self.assertEqual(res['allowed_explicit'], {
                    'ok': True, 'mac': '02:aa:bb:cc:dd:ee', 'iface': 'br-lan',
                })
                self.assertEqual(res['invoked'], 2)

    def test_nonzero_exit_and_signal_report_failure(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                ew = self.make_etherwake('etherwake-fail', exit_code=1)
                res = self.run_ucode(exe, f"""
import * as wol from 'cortex.wol';
const uci = {{ foreach: function() {{}}, get_all: function() {{ return null; }} }};
const r_exit1 = wol.wake({{ mac: '02:aa:bb:cc:dd:ee', iface: 'br-lan' }}, {{
    bins: [ {json.dumps(str(ew))} ],
    sys_net: {json.dumps(str(self.sys_net))},
    uci
}});
const r_neg1 = wol.wake({{ mac: '02:aa:bb:cc:dd:ee', iface: 'br-lan' }}, {{
    bins: [ {json.dumps(str(ew))} ],
    sys_net: {json.dumps(str(self.sys_net))},
    uci,
    system: function() {{ return -1; }}
}});
const r_sig = wol.wake({{ mac: '02:aa:bb:cc:dd:ee', iface: 'br-lan' }}, {{
    bins: [ {json.dumps(str(ew))} ],
    sys_net: {json.dumps(str(self.sys_net))},
    uci,
    system: function() {{ return -9; }}
}});
print(sprintf('%J', {{ r_exit1, r_neg1, r_sig }}));
""")
                for key in ('r_exit1', 'r_neg1', 'r_sig'):
                    self.assertFalse(res[key]['ok'], key)
                    self.assertIn('Failed', res[key]['error'], key)

    def test_easywrt_rpcd_exposes_wol_status_and_wake(self):
        for exe in BINS:
            with self.subTest(exe=exe):
                ew = self.make_etherwake('etherwake-rpc', exit_code=0)
                mod_dir = self.base / 'mod'
                (mod_dir / 'cortex').mkdir(parents=True, exist_ok=True)
                # Patch DEFAULT_BINS and /sys/class/net in a temporary copy of cortex/wol.uc
                # so easywrt.uc exercises the real rpcd entry points hermetically.
                wol_copy = (
                    WOL_MOD.read_text()
                    .replace("'/usr/bin/etherwake', '/usr/sbin/etherwake'", json.dumps(str(ew)))
                    .replace("'/sys/class/net'", json.dumps(str(self.sys_net)))
                )
                (mod_dir / 'cortex/wol.uc').write_text(wol_copy)
                (mod_dir / 'uci.uc').write_text("""
export function cursor() {
    return {
        foreach: function(conf, sec_type, cb) {
            if (conf == 'network' && sec_type == 'interface') {
                cb({ '.name': 'lan', device: 'br-lan', proto: 'static' });
                cb({ '.name': 'wan', device: 'eth1', proto: 'dhcp' });
            }
            if (conf == 'firewall' && sec_type == 'zone')
                cb({ name: 'wan', network: [ 'wan' ], masq: '1' });
        },
        get_all: function() { return null; }
    };
};
""")
                rpc_src = EASYWRT_RPC.read_text().replace(
                    "return { 'easywrt':", "const obj = { 'easywrt':"
                )
                if self.argv_log.exists():
                    self.argv_log.unlink()
                script = self.base / 'rpc_test.uc'
                script.write_text(rpc_src + """
const st = obj['easywrt'].wol_status.call();
const ok = obj['easywrt'].wake.call({ args: { mac: '02:AA:BB:CC:DD:EE', iface: 'br-lan' } });
const bad = obj['easywrt'].wake.call({ args: { mac: '02:AA:BB:CC:DD:EE', iface: 'eth1' } });
print(sprintf('%J', { st, ok, bad, wake_args: obj['easywrt'].wake.args }));
""")
                out = subprocess.check_output(
                    [str(exe), '-L', str(exe.parent / '*.so'), '-L', str(mod_dir / '*.uc'), str(script)],
                    timeout=15)
                res = json.loads(out)
                self.assertEqual(res['st'], {'available': True})
                self.assertEqual(res['ok'], {'ok': True, 'mac': '02:aa:bb:cc:dd:ee', 'iface': 'br-lan'})
                self.assertFalse(res['bad']['ok'])
                self.assertEqual(res['wake_args'], {'mac': '', 'iface': ''})
                self.assertEqual(self.argv_log.read_text().splitlines(),
                                 ['-i', 'br-lan', '02:aa:bb:cc:dd:ee'])


if __name__ == '__main__':
    unittest.main()
