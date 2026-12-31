"""End-to-end verification for merged administrator management (#97, #98, #99).

Covers only behaviour that ships in core on current main:
  1. Role x ACL x menu matrix read from the real overlay files.
  2. Account -> session -> revoke flow through the real rpcd plugin and the
     audit messages parsed by the real timeline code.
  3. Upgrade from r29-style administrator logins, preserving accounts and roles.
  4. Account and SSH audit events hidden from non-admin callers through the real
     timeline plugin.
"""
import calendar
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
ACL_DIR = OVERLAY / 'usr/share/rpcd/acl.d'
MENU_DIR = OVERLAY / 'usr/share/luci/menu.d'
CORTEX_DIR = OVERLAY / 'usr/share/ucode/cortex'
RPCD_PLUGIN = OVERLAY / 'usr/share/rpcd/ucode/easywrt-admins.uc'
TIMELINE_PLUGIN = OVERLAY / 'usr/share/rpcd/ucode/easywrt-timeline.uc'
MENU_MIGRATION = OVERLAY / 'etc/uci-defaults/97-easywrt-menu-acl'


def discover_ucode_builds():
    found = []
    seen = set()
    env_bin = os.environ.get('UCODE_BIN')
    if env_bin:
        p = Path(env_bin)
        if p.is_file() and (p.parent / 'fs.so').exists():
            rp = p.resolve()
            seen.add(rp)
            found.append(rp)
    for pattern in ('.work/ctest*/ucode', '.work/ucode-src/build/ucode'):
        for p in sorted(ROOT.glob(pattern)):
            if p.is_file() and (p.parent / 'fs.so').exists():
                rp = p.resolve()
                if rp not in seen:
                    seen.add(rp)
                    found.append(rp)
    sys_ucode = shutil.which('ucode')
    if sys_ucode:
        p = Path(sys_ucode)
        if p.is_file() and (p.parent / 'fs.so').exists():
            rp = p.resolve()
            if rp not in seen:
                seen.add(rp)
                found.append(rp)
    return found


BUILDS = discover_ucode_builds()


def ts(y, mo, d, h=0, mi=0, s=0):
    return calendar.timegm((y, mo, d, h, mi, s))


def run_ucode_script(binary, script_text, lib_dirs, env=None):
    with tempfile.NamedTemporaryFile('w', suffix='.uc', delete=False) as tf:
        tf.write(script_text)
        script_path = Path(tf.name)
    try:
        cmd = [str(binary), '-L', str(binary.parent / '*.so')]
        for d in lib_dirs:
            cmd.extend(['-L', str(d)])
        cmd.extend(['--', str(script_path)])
        proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=15)
        if proc.returncode != 0:
            raise AssertionError(
                f'ucode exited {proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}'
            )
        return proc.stdout
    finally:
        script_path.unlink(missing_ok=True)


FAKE_UCI_EXPORT = r"""
'use strict';
import * as fs from 'fs';
let path = getenv('UCI_STATE');
let data = json(fs.readfile(path));
if (type(data) != 'object' || data == null) data = {};
let seq = 1000;
function secs(cfg) {
    if (!data[cfg]) data[cfg] = [];
    return data[cfg];
}
function find(cfg, name) {
    for (let s in secs(cfg))
        if (s['.name'] == name) return s;
    return null;
}
export function cursor() {
    return {
        foreach: (cfg, stype, cb) => {
            for (let s in secs(cfg))
                if (!stype || s['.type'] == stype) cb({ ...s });
        },
        get: (cfg, name, opt) => {
            let s = find(cfg, name);
            if (!s) return null;
            return opt != null ? s[opt] : s['.type'];
        },
        get_all: (cfg, name) => {
            let s = find(cfg, name);
            return s ? { ...s } : null;
        },
        add: (cfg, stype) => {
            let name = 'cfg' + (seq++);
            push(secs(cfg), { '.name': name, '.type': stype });
            return name;
        },
        set: (cfg, name, opt, val) => {
            let s = find(cfg, name);
            if (val == null) {
                if (!s) {
                    s = { '.name': name, '.type': opt };
                    push(secs(cfg), s);
                } else {
                    s['.type'] = opt;
                }
                return true;
            }
            if (!s) return false;
            s[opt] = type(val) == 'array' ? [ ...val ] : val;
            return true;
        },
        delete: (cfg, name, opt) => {
            let arr = secs(cfg);
            for (let i = 0; i < length(arr); i++) {
                if (arr[i]['.name'] != name) continue;
                if (opt != null) delete arr[i][opt];
                else splice(arr, i, 1);
                return true;
            }
            return false;
        },
        commit: (cfg) => {
            fs.writefile(path, sprintf('%J', data));
            return true;
        },
        changes: (cfg) => ({}),
        revert: (cfg) => true
    };
};
"""

FAKE_UCI_REQUIRE = FAKE_UCI_EXPORT.replace(
    'export function cursor() {', 'function cursor() {'
).replace('    };\n};', '    };\n};\nreturn { cursor: cursor };')

FAKE_LUCI = r'''
'use strict';
function crypt(pw, salt) {
    if (type(pw) != 'string' || type(salt) != 'string') return null;
    let m = match(salt, /^(\$6\$[^$]+\$)/);
    let prefix = m ? m[1] : salt;
    let out = prefix + pw;
    while (length(out) < 70) out += 'x';
    return out;
}
function getspnam(user) {
    if (user == 'root') return { pwdp: crypt('RootPass123!', '$6$rootsalt00000001$') };
    return null;
}
return { crypt: crypt, getspnam: getspnam };
'''

FAKE_UBUS = r'''
'use strict';
let sessions = {};
let destroyed = [];
function connect() {
    return {
        defer: (obj, method, params, cb, data_cb) => {
            if (obj == 'session' && method == 'get') {
                let s = sessions[params?.ubus_rpc_session];
                cb(s ? 0 : 4, s ? { values: { username: s.data?.username } } : null);
                return true;
            }
            if (obj == 'session' && method == 'list') {
                for (let id, s in sessions)
                    if (data_cb) data_cb({ ubus_rpc_session: id, ...s });
                cb(0, null);
                return true;
            }
            if (obj == 'session' && method == 'destroy') {
                let id = params?.ubus_rpc_session;
                if (id in sessions) {
                    delete sessions[id];
                    push(destroyed, id);
                    cb(0, {});
                } else {
                    cb(4, null);
                }
                return true;
            }
            if (obj == 'network.interface' && method == 'dump') {
                cb(0, {});
                return true;
            }
            cb(1, null);
            return false;
        },
        call: (obj, method, params) => null,
        disconnect: () => {}
    };
}
return { connect: connect, sessions: sessions, destroyed: destroyed };
'''


def write_module_files(directory, files):
    directory.mkdir(parents=True, exist_ok=True)
    for rel, content in files.items():
        target = directory / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)


def load_role_acls(binary):
    script = (
        'import { ROLE_ACLS, ROLE_LABELS } from "cortex.admins";\n'
        'print(sprintf("%J", { acls: ROLE_ACLS, labels: ROLE_LABELS }));\n'
    )
    return json.loads(run_ucode_script(binary, script, [OVERLAY / 'usr/share/ucode/*.uc']))


def load_acls():
    acls = {}
    for path in sorted(ACL_DIR.glob('*.json')):
        acls.update(json.loads(path.read_text()))
    return acls


def load_menu():
    menu = {}
    for path in sorted(MENU_DIR.glob('*.json')):
        menu.update(json.loads(path.read_text()))
    return menu


def role_grants(role_acl, all_acls):
    grants = {
        'read': {'ubus': {}, 'uci': set(), 'cgi-io': set()},
        'write': {'ubus': {}, 'uci': set(), 'cgi-io': set()},
    }
    for scope in ('read', 'write'):
        groups = role_acl[scope]
        selected = list(all_acls.keys()) if '*' in groups else groups
        for grp in selected:
            entry = all_acls.get(grp)
            if not entry:
                continue
            block = entry.get(scope, {})
            for obj, methods in block.get('ubus', {}).items():
                grants[scope]['ubus'].setdefault(obj, set()).update(methods)
            for cfg in block.get('uci', []):
                grants[scope]['uci'].add(cfg)
            for cgi in block.get('cgi-io', []):
                grants[scope]['cgi-io'].add(cgi)
    return grants


def can_ubus(grants, scope, obj, method):
    methods = grants[scope]['ubus'].get(obj, set())
    return '*' in methods or method in methods


def visible_routes(menu, groups):
    return {
        route for route, node in menu.items()
        if node.get('action', {}).get('type') != 'firstchild'
        and ('*' in groups or set(node.get('depends', {}).get('acl', [])).issubset(groups))
    }


def run_timeline(binary, lines, tz='UTC'):
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        mod_dir = base / 'cortex'
        mod_dir.mkdir()
        logfile = base / 'logread'
        fixture = base / 'fixture'
        fixture.write_text('\n'.join(lines) + '\n')
        logfile.write_text(f'#!/bin/sh\ncat "{fixture}"\n')
        logfile.chmod(0o700)
        src = (CORTEX_DIR / 'timeline.uc').read_text()
        src = (
            src.replace("const LOGREAD = '/sbin/logread';", f"const LOGREAD = '{logfile}';")
            .replace("const HISTORY = '/usr/share/ucode/cortex/eventhistory.uc';",
                     f"const HISTORY = '{mod_dir / 'eventhistory.uc'}';")
            .replace("const MARKER = '/etc/easywrt-analytics/events.enabled';",
                     f"const MARKER = '{base / 'events.enabled'}';")
        )
        (mod_dir / 'timeline.uc').write_text(src)
        script = 'import { snapshot } from "cortex.timeline";\nprint(sprintf("%J", snapshot({ include_admins: true })));\n'
        out = run_ucode_script(binary, script, [base / '*.uc'], env=dict(os.environ, TZ=tz))
        return json.loads(out)


@unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
class RoleAclMenuMatrixTest(unittest.TestCase):
    def test_role_acl_matrix_from_real_overlay_files(self):
        all_acls = load_acls()
        menu = load_menu()
        for required in (
            'easywrt-monitoring', 'easywrt-network', 'easywrt-system',
            'easywrt-self', 'easywrt-admins', 'easywrt-timeline',
        ):
            self.assertIn(required, all_acls)

        for binary in BUILDS:
            with self.subTest(binary=str(binary)):
                runtime = load_role_acls(binary)
                role_acls = runtime['acls']
                self.assertEqual(set(role_acls), {'admin', 'network_admin', 'viewer'})
                self.assertEqual(runtime['labels'], {
                    'admin': 'Administrator',
                    'network_admin': 'Network Admin',
                    'viewer': 'Viewer',
                })
                self.assertEqual(role_acls['admin'], {'read': ['*'], 'write': ['*']})

                g = {role: role_grants(role_acls[role], all_acls) for role in role_acls}

                for role in ('admin', 'network_admin', 'viewer'):
                    self.assertTrue(can_ubus(g[role], 'read', 'easywrt.admins', 'whoami'))
                    self.assertTrue(can_ubus(g[role], 'write', 'easywrt.admins', 'change_my_password'))
                    self.assertTrue(can_ubus(g[role], 'read', 'easywrt.timeline', 'events'))

                for obj, method in (
                    ('system', 'board'), ('network.interface', 'dump'),
                    ('easywrt', 'health'), ('easywrt', 'dependencies'),
                ):
                    for role in ('admin', 'network_admin', 'viewer'):
                        self.assertTrue(can_ubus(g[role], 'read', obj, method), f'{role} {obj}.{method}')

                for cfg in ('network', 'dhcp', 'firewall'):
                    self.assertIn(cfg, g['network_admin']['write']['uci'])
                    self.assertNotIn(cfg, g['viewer']['write']['uci'])
                    self.assertNotIn(cfg, g['viewer']['read']['uci'])
                self.assertTrue(can_ubus(g['network_admin'], 'write', 'cortex.wan', 'mtu_probe'))
                self.assertFalse(can_ubus(g['viewer'], 'write', 'cortex.wan', 'mtu_probe'))

                for obj, method in (
                    ('easywrt.update', 'install'), ('easywrt.addons', 'feature_apply'),
                    ('easywrt.backup', 'create'), ('cortex.isp', 'set_settings'),
                ):
                    self.assertTrue(can_ubus(g['admin'], 'write', obj, method))
                    self.assertFalse(can_ubus(g['network_admin'], 'write', obj, method))
                    self.assertFalse(can_ubus(g['viewer'], 'write', obj, method))
                self.assertIn('system', g['admin']['read']['uci'])
                self.assertNotIn('system', g['network_admin']['read']['uci'])
                self.assertNotIn('system', g['viewer']['read']['uci'])

                for method in ('list', 'sessions', 'ssh_get'):
                    self.assertTrue(can_ubus(g['admin'], 'read', 'easywrt.admins', method))
                    self.assertFalse(can_ubus(g['network_admin'], 'read', 'easywrt.admins', method))
                    self.assertFalse(can_ubus(g['viewer'], 'read', 'easywrt.admins', method))
                for method in (
                    'create', 'update', 'reset_password', 'delete',
                    'revoke_session', 'revoke_other_sessions', 'set_timeout',
                    'ssh_key_add', 'ssh_key_delete', 'ssh_settings_set',
                ):
                    self.assertTrue(can_ubus(g['admin'], 'write', 'easywrt.admins', method))
                    self.assertFalse(can_ubus(g['network_admin'], 'write', 'easywrt.admins', method))
                    self.assertFalse(can_ubus(g['viewer'], 'write', 'easywrt.admins', method))

                admin_menu = json.loads((MENU_DIR / 'easywrt-admins.json').read_text())
                self.assertEqual(admin_menu['admin/admins']['depends']['acl'], ['easywrt-admins'])
                self.assertEqual(admin_menu['admin/admins']['action'], {'type': 'view', 'path': 'cortex/admins'})
                for route, node in menu.items():
                    if node.get('action', {}).get('type') == 'firstchild':
                        continue
                    self.assertNotIn('luci-app-cortex', node.get('depends', {}).get('acl', []), route)

                admin_routes = visible_routes(menu, {'*'})
                network_routes = visible_routes(menu, set(role_acls['network_admin']['read']))
                viewer_routes = visible_routes(menu, set(role_acls['viewer']['read']))
                self.assertIn('admin/admins', admin_routes)
                self.assertNotIn('admin/admins', network_routes)
                self.assertNotIn('admin/admins', viewer_routes)
                self.assertIn('admin/status/logs/events', admin_routes)
                self.assertIn('admin/status/logs/events', network_routes)
                self.assertIn('admin/status/logs/events', viewer_routes)
                self.assertNotIn('admin/settings/system', viewer_routes)
                self.assertIn('admin/settings/networks', network_routes)

    def test_plugin_methods_match_acl_declarations(self):
        all_acls = load_acls()
        declared = (
            set(all_acls['easywrt-self']['read']['ubus']['easywrt.admins'])
            | set(all_acls['easywrt-self']['write']['ubus']['easywrt.admins'])
            | set(all_acls['easywrt-admins']['read']['ubus']['easywrt.admins'])
            | set(all_acls['easywrt-admins']['write']['ubus']['easywrt.admins'])
        )
        for binary in BUILDS:
            with self.subTest(binary=str(binary)):
                script = (
                    f'let plugin = loadfile({json.dumps(str(RPCD_PLUGIN))}, {{ raw_mode: true }})();\n'
                    'print(sprintf("%J", keys(plugin["easywrt.admins"])));\n'
                )
                actual = set(json.loads(run_ucode_script(
                    binary, script, [OVERLAY / 'usr/share/ucode/*.uc']
                )))
                self.assertEqual(actual, declared)
                self.assertIn('ssh_get', actual)
                self.assertIn('ssh_settings_set', actual)


@unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
class AccountSessionRevokeTimelineTest(unittest.TestCase):
    def test_account_session_revoke_through_real_plugin(self):
        for binary in BUILDS:
            with self.subTest(binary=str(binary)):
                with tempfile.TemporaryDirectory() as tmp:
                    base = Path(tmp)
                    state = {
                        'rpcd': [
                            {'.name': 'root_login', '.type': 'login', 'username': 'root',
                             'password': '$p$root', 'read': ['*'], 'write': ['*']}
                        ],
                        'easywrt-admins': [],
                    }
                    state_path = base / 'uci.json'
                    state_path.write_text(json.dumps(state))
                    mods = base / 'mods'
                    write_module_files(mods, {
                        'uci.uc': FAKE_UCI_REQUIRE,
                        'ubus.uc': FAKE_UBUS,
                        'luci/core.uc': FAKE_LUCI,
                    })
                    script = f'''
import * as fs from 'fs';
let ubus = require('ubus');
let plugin = loadfile({json.dumps(str(RPCD_PLUGIN))}, {{ raw_mode: true }})();
let obj = plugin['easywrt.admins'];
function call(name, args) {{
    let reply = null;
    obj[name].call({{ args: args, reply: (r) => {{ reply = r; }} }});
    return reply;
}}
ubus.sessions.sid_root = {{ timeout: 3600, expires: 3400, data: {{ username: 'root' }} }};
let created = call('create', {{
    ubus_rpc_session: 'sid_root', current_password: 'RootPass123!',
    username: 'alice', password: 'AlicePass123!', role: 'network_admin', display_name: 'Alice'
}});
ubus.sessions.sid_alice = {{ timeout: 3600, expires: 3000, data: {{ username: 'alice' }} }};
let listed = call('list', {{ ubus_rpc_session: 'sid_root' }});
let who = call('whoami', {{ ubus_rpc_session: 'sid_alice' }});
let sessions = call('sessions', {{ ubus_rpc_session: 'sid_root' }});
let ref = null;
for (let s in sessions.sessions)
    if (s.username == 'alice') ref = s.session_ref;
let revoked = call('revoke_session', {{ ubus_rpc_session: 'sid_root', session_ref: ref }});
let after = call('sessions', {{ ubus_rpc_session: 'sid_root' }});
let saved = json(fs.readfile(getenv('UCI_STATE')));
let alice_login = null;
for (let s in saved.rpcd)
    if (s.username == 'alice') alice_login = {{ read: s.read, write: s.write, prefix: substr(s.password, 0, 3) }};
let alice_meta = null;
for (let s in saved['easywrt-admins'])
    if (s.username == 'alice') alice_meta = {{ role: s.role, display_name: s.display_name }};
print(sprintf('%J', {{
    created, listed, who, sessions, ref, revoked, after,
    destroyed: ubus.destroyed, alice_login, alice_meta
}}));
'''
                    env = dict(os.environ, UCI_STATE=str(state_path))
                    out = json.loads(run_ucode_script(
                        binary, script, [mods / '*.uc', OVERLAY_GLOB := str(OVERLAY / 'usr/share/ucode/*.uc')], env=env
                    ))
                    self.assertTrue(out['created']['ok'], out['created'])
                    alice = [a for a in out['listed']['accounts'] if a['username'] == 'alice']
                    self.assertEqual(len(alice), 1)
                    self.assertEqual(alice[0]['role'], 'network_admin')
                    self.assertEqual(alice[0]['active_sessions'], 1)
                    self.assertEqual(out['who']['username'], 'alice')
                    self.assertEqual(out['who']['role'], 'network_admin')
                    self.assertFalse(out['who']['can_manage_admins'])
                    self.assertRegex(out['ref'], r'^s_[0-9a-f]{16}$')
                    self.assertEqual(out['revoked'], {'ok': True, 'revoked': 1})
                    self.assertEqual([s for s in out['after']['sessions'] if s['username'] == 'alice'], [])
                    self.assertEqual(out['destroyed'], ['sid_alice'])
                    self.assertEqual(out['alice_login']['read'], load_role_acls(binary)['acls']['network_admin']['read'])
                    self.assertEqual(out['alice_login']['write'], load_role_acls(binary)['acls']['network_admin']['write'])
                    self.assertEqual(out['alice_login']['prefix'], '$6$')
                    self.assertEqual(out['alice_meta'], {'role': 'network_admin', 'display_name': 'Alice'})

    def test_account_and_revoke_audit_lines_from_real_library_parse_in_timeline(self):
        for binary in BUILDS:
            with self.subTest(binary=str(binary)):
                with tempfile.TemporaryDirectory() as tmp:
                    base = Path(tmp)
                    state = {
                        'rpcd': [
                            {'.name': 'root_login', '.type': 'login', 'username': 'root',
                             'password': '$p$root', 'read': ['*'], 'write': ['*']}
                        ],
                        'easywrt-admins': [],
                    }
                    state_path = base / 'uci.json'
                    state_path.write_text(json.dumps(state))
                    mods = base / 'mods'
                    write_module_files(mods, {
                        'uci.uc': FAKE_UCI_REQUIRE,
                        'ubus.uc': FAKE_UBUS,
                        'luci/core.uc': FAKE_LUCI,
                    })
                    script = '''
import * as admins from 'cortex.admins';
let ubus = require('ubus');
let uci = require('uci');
let core = require('luci.core');
let logs = [];
ubus.sessions.sid_root = { timeout: 3600, expires: 3400, data: { username: 'root' } };
function ubus_call(obj, method, params) {
    if (obj == 'session' && method == 'get') {
        let s = ubus.sessions[params?.ubus_rpc_session];
        return s ? { values: { username: s.data?.username } } : null;
    }
    if (obj == 'session' && method == 'list') {
        let out = {};
        for (let id, s in ubus.sessions) out[id] = s;
        return out;
    }
    if (obj == 'session' && method == 'destroy') {
        let id = params?.ubus_rpc_session;
        if (!(id in ubus.sessions)) return null;
        delete ubus.sessions[id];
        push(ubus.destroyed, id);
        return {};
    }
    return null;
}
let deps = {
    cursor: () => uci.cursor(),
    crypt: core.crypt,
    getspnam: core.getspnam,
    urandom: (n) => 'abcdefghijklmnop',
    ubus_call: ubus_call,
    set_system_password: () => true,
    reload_rpcd: () => {},
    chmod_config: () => {},
    audit_log: (msg) => push(logs, msg),
    now: () => 1700000000,
    step_up_path: '/nonexistent/easywrt-admins-stepup.json'
};
let created = admins.create({
    ubus_rpc_session: 'sid_root', current_password: 'RootPass123!',
    username: 'alice', password: 'AlicePass123!', role: 'viewer', display_name: 'Alice'
}, deps);
ubus.sessions.sid_alice = { timeout: 3600, expires: 3000, data: { username: 'alice' } };
let ref = admins.make_session_ref('sid_alice');
let revoked = admins.revoke_session({ ubus_rpc_session: 'sid_root', session_ref: ref }, deps);
print(sprintf('%J', { created, revoked, logs }));
'''
                    env = dict(os.environ, UCI_STATE=str(state_path))
                    out = json.loads(run_ucode_script(
                        binary, script, [mods / '*.uc', str(OVERLAY / 'usr/share/ucode/*.uc')], env=env
                    ))
                    self.assertTrue(out['created']['ok'], out['created'])
                    self.assertEqual(out['revoked'], {'ok': True, 'revoked': 1})
                    self.assertEqual(out['logs'], [
                        'account_created actor=root target=alice role=viewer',
                        'session_revoked actor=root target=alice',
                    ])
                    lines = [
                        f'Mon Jan  1 10:00:0{i} 2026 auth.notice easywrt-admins: {msg}'
                        for i, msg in enumerate(out['logs'])
                    ]
                    doc = run_timeline(binary, lines)
                    events = [e for e in doc['events'] if e['source'] == 'easywrt-admins']
                    self.assertEqual([(e['action'], e['detail']) for e in events], [
                        ('Admin session signed out', 'alice by root'),
                        ('Admin account created', 'alice (Viewer) by root'),
                    ])


@unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
class R29UpgradeMigrationTest(unittest.TestCase):
    def test_menu_acl_upgrade_preserves_r29_role_logins_and_plugin_reads_them(self):
        for binary in BUILDS:
            with self.subTest(binary=str(binary)):
                roles = load_role_acls(binary)['acls']
                state = {
                    'rpcd': [
                        {'.name': 'root_login', '.type': 'login', 'username': 'root',
                         'password': '$p$root', 'read': ['*'], 'write': ['*']},
                        {'.name': 'ops_login', '.type': 'login', 'username': 'ops',
                         'password': '$6$opsalt$ops', 'read': ['*'], 'write': ['*']},
                        {'.name': 'netops_login', '.type': 'login', 'username': 'netops',
                         'password': '$6$netsalt$netops',
                         'read': roles['network_admin']['read'], 'write': roles['network_admin']['write']},
                        {'.name': 'viewer_login', '.type': 'login', 'username': 'viewer',
                         'password': '$6$viewersalt$viewer',
                         'read': roles['viewer']['read'], 'write': roles['viewer']['write']},
                        {'.name': 'legacy_login', '.type': 'login', 'username': 'legacy',
                         'password': '$6$legacysalt$legacy',
                         'read': ['luci-app-cortex'], 'write': ['luci-app-cortex']},
                    ],
                    'easywrt-admins': [
                        {'.name': 'main', '.type': 'settings', 'session_timeout': '1800'},
                        {'.name': 'ops_meta', '.type': 'account', 'username': 'ops',
                         'role': 'admin', 'display_name': 'Ops', 'disabled': '0'},
                        {'.name': 'netops_meta', '.type': 'account', 'username': 'netops',
                         'role': 'network_admin', 'display_name': 'Net Ops', 'disabled': '0'},
                        {'.name': 'viewer_meta', '.type': 'account', 'username': 'viewer',
                         'role': 'viewer', 'display_name': 'Viewer', 'disabled': '0'},
                    ],
                }
                with tempfile.TemporaryDirectory() as tmp:
                    base = Path(tmp)
                    state_path = base / 'uci.json'
                    state_path.write_text(json.dumps(state))
                    mods = base / 'mods'
                    write_module_files(mods, {
                        'uci.uc': FAKE_UCI_REQUIRE,
                        'ubus.uc': FAKE_UBUS,
                        'luci/core.uc': FAKE_LUCI,
                    })
                    mig_mods = base / 'mig_mods'
                    write_module_files(mig_mods, {'uci.uc': FAKE_UCI_EXPORT})
                    shim_dir = base / 'bin'
                    shim_dir.mkdir()
                    shim = shim_dir / 'ucode'
                    shim.write_text(
                        '#!/bin/sh\n'
                        f'exec "{binary}" -L "{binary.parent}/*.so" -L "{mig_mods}/*.uc" "$@"\n'
                    )
                    shim.chmod(0o755)
                    env = dict(os.environ, UCI_STATE=str(state_path), PATH=f'{shim_dir}:{os.environ["PATH"]}')
                    cmd = ['/bin/sh', '-c', f'( . "{MENU_MIGRATION}" )']
                    for _ in range(2):
                        proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=15)
                        self.assertEqual(proc.returncode, 0, proc.stderr)
                    migrated = json.loads(state_path.read_text())
                    sections = {s['.name']: s for s in migrated['rpcd']}
                    self.assertEqual(sections['root_login']['read'], ['*'])
                    self.assertEqual(sections['ops_login']['read'], ['*'])
                    self.assertEqual(sections['netops_login']['read'], roles['network_admin']['read'])
                    self.assertEqual(sections['netops_login']['write'], roles['network_admin']['write'])
                    self.assertEqual(sections['viewer_login']['read'], roles['viewer']['read'])
                    self.assertEqual(sections['viewer_login']['write'], roles['viewer']['write'])
                    added = ['easywrt-monitoring', 'easywrt-network', 'easywrt-system']
                    self.assertEqual(sections['legacy_login']['read'], ['luci-app-cortex'] + added)
                    self.assertEqual(sections['legacy_login']['write'], ['luci-app-cortex'] + added)

                    # Real plugin reads the upgraded r29-style logins and metadata.
                    script = f'''
let ubus = require('ubus');
let uci = require('uci');
let plugin = loadfile({json.dumps(str(RPCD_PLUGIN))}, {{ raw_mode: true }})();
let obj = plugin['easywrt.admins'];
function call(name, args) {{
    let reply = null;
    obj[name].call({{ args: args, reply: (r) => {{ reply = r; }} }});
    return reply;
}}
ubus.sessions.sid_root = {{ timeout: 1800, expires: 1700, data: {{ username: 'root' }} }};
ubus.sessions.sid_netops = {{ timeout: 1800, expires: 1600, data: {{ username: 'netops' }} }};
ubus.sessions.sid_viewer = {{ timeout: 1800, expires: 1500, data: {{ username: 'viewer' }} }};
let listed = call('list', {{ ubus_rpc_session: 'sid_root' }});
let who_netops = call('whoami', {{ ubus_rpc_session: 'sid_netops' }});
let who_viewer = call('whoami', {{ ubus_rpc_session: 'sid_viewer' }});
let by_name = {{}};
for (let a in listed.accounts) by_name[a.username] = a;
print(sprintf('%J', {{
    timeout: listed.session_timeout,
    ops: by_name.ops.role,
    netops: by_name.netops.role,
    viewer: by_name.viewer.role,
    who_netops, who_viewer
}}));
'''
                    env = dict(os.environ, UCI_STATE=str(state_path))
                    out = json.loads(run_ucode_script(
                        binary, script, [mods / '*.uc', str(OVERLAY / 'usr/share/ucode/*.uc')], env=env
                    ))
                    self.assertEqual(out['timeout'], 1800)
                    self.assertEqual(out['ops'], 'admin')
                    self.assertEqual(out['netops'], 'network_admin')
                    self.assertEqual(out['viewer'], 'viewer')
                    self.assertEqual(out['who_netops']['role'], 'network_admin')
                    self.assertFalse(out['who_netops']['can_manage_admins'])
                    self.assertEqual(out['who_viewer']['role'], 'viewer')
                    self.assertFalse(out['who_viewer']['can_manage_admins'])
                    self.assertEqual(json.loads(state_path.read_text()), migrated)


@unittest.skipUnless(BUILDS, 'requires local ucode with fs.so')
class TimelineAdminVisibilityTest(unittest.TestCase):
    def test_account_and_ssh_events_hidden_from_non_admins(self):
        for binary in BUILDS:
            with self.subTest(binary=str(binary)):
                fp = 'SHA256:0123456789abcdefghijklmnopqrstuvwxyzABCDEFG'
                lines = [
                    'Mon Jan  1 10:00:00 2026 auth.notice easywrt-admins: account_created actor=root target=alice role=network_admin',
                    'Mon Jan  1 10:00:01 2026 auth.notice easywrt-admins: account_updated actor=root target=alice role=viewer disabled=0 changed=role,display_name revoked=1',
                    f'Mon Jan  1 10:00:02 2026 auth.notice easywrt-admins: ssh_key_added actor=root type=ssh-ed25519 fp={fp}',
                    f'Mon Jan  1 10:00:03 2026 auth.notice easywrt-admins: ssh_key_deleted actor=root type=ssh-ed25519 fp={fp}',
                    'Mon Jan  1 10:00:04 2026 auth.notice easywrt-admins: ssh_settings_updated actor=root enable=1 password_auth=0 root_password_auth=0 lan_only=1 scope=lan',
                    'Mon Jan  1 10:00:05 2026 auth.notice easywrt-admins: session_revoked actor=root target=alice',
                    'Mon Jan  1 10:00:06 2026 auth.notice easywrt-admins: account_created actor=root target=mallory role=admin password=SecretPw99!',
                    f'Mon Jan  1 10:00:07 2026 auth.notice easywrt-admins: ssh_key_added actor=root type=ssh-ed25519 fp={fp} blob=SecretBlob',
                    "Mon Jan  1 10:00:08 2026 daemon.notice netifd: Interface 'wan' is up",
                ]
                fake_ubus = r'''
'use strict';
let allow = { sid_admin: true, sid_network_admin: false, sid_viewer: false };
function connect() {
    return {
        defer: (obj, method, params, cb) => {
            if (obj == 'session' && method == 'access') {
                let ok = params?.scope == 'ubus' && params?.object == 'easywrt.admins' &&
                    params?.function == 'list' && allow[params?.ubus_rpc_session] === true;
                cb(0, { access: ok });
                return true;
            }
            cb(1, null);
            return false;
        },
        disconnect: () => {}
    };
}
return { connect: connect };
'''
                plugin_src = TIMELINE_PLUGIN.read_text()
                from_ts, to_ts = ts(2026, 1, 1, 9, 0, 0), ts(2026, 1, 1, 11, 0, 0)
                script = (
                    'let plugin = loadfile(' + json.dumps(str(TIMELINE_PLUGIN)) + ', { raw_mode: true })();\n'
                    'let obj = plugin["easywrt.timeline"];\n'
                    'let out = {};\n'
                    'for (let role in [ "admin", "network_admin", "viewer", "none" ]) {\n'
                    '    let sid = role == "none" ? "" : "sid_" + role;\n'
                    '    for (let rangeMode in [ false, true ]) {\n'
                    '        let reply = null;\n'
                    '        let args = { ubus_rpc_session: sid };\n'
                    f'        if (rangeMode) {{ args.from = {from_ts}; args.to = {to_ts}; }}\n'
                    '        let req = { args: args, reply: (r) => { reply = r; } };\n'
                    '        let direct = obj.events.call(req);\n'
                    '        if (reply == null && direct != null) reply = direct;\n'
                    '        out[role + (rangeMode ? "_range" : "")] = reply;\n'
                    '    }\n'
                    '}\n'
                    'print(sprintf("%J", out));\n'
                )
                # Use run_timeline helper with extra modules and custom expression.
                with tempfile.TemporaryDirectory() as tmp:
                    base = Path(tmp)
                    mod_dir = base / 'cortex'
                    mod_dir.mkdir()
                    logfile = base / 'logread'
                    fixture = base / 'fixture'
                    fixture.write_text('\n'.join(lines) + '\n')
                    logfile.write_text(f'#!/bin/sh\ncat "{fixture}"\n')
                    logfile.chmod(0o700)
                    src = (CORTEX_DIR / 'timeline.uc').read_text()
                    src = (
                        src.replace("const LOGREAD = '/sbin/logread';", f"const LOGREAD = '{logfile}';")
                        .replace("const HISTORY = '/usr/share/ucode/cortex/eventhistory.uc';",
                                 f"const HISTORY = '{mod_dir / 'eventhistory.uc'}';")
                        .replace("const MARKER = '/etc/easywrt-analytics/events.enabled';",
                                 f"const MARKER = '{base / 'events.enabled'}';")
                    )
                    (mod_dir / 'timeline.uc').write_text(src)
                    # Saved history takes another path than the live log.
                    (base / 'events.enabled').write_text('')
                    (mod_dir / 'eventhistory.uc').write_text(
                        'export function history() { return [\n'
                        f'{{ time: {ts(2026, 1, 1, 9, 30, 0)}, category: "system", device: "admins", '
                        'action: "Admin account deleted", detail: "olduser by root", source: "easywrt-admins" },\n'
                        f'{{ time: {ts(2026, 1, 1, 9, 31, 0)}, category: "system", device: "wan", '
                        'action: "Saved event", detail: "", source: "netifd" }\n'
                        ']; };\n'
                    )
                    (base / 'ubus.uc').write_text(fake_ubus)
                    (base / 'easywrt-timeline.uc').write_text(plugin_src)
                    script = script.replace(str(TIMELINE_PLUGIN), str(base / 'easywrt-timeline.uc'))
                    out = json.loads(run_ucode_script(
                        binary, script, [base / '*.uc', str(OVERLAY / 'usr/share/ucode/*.uc')],
                        env=dict(os.environ, TZ='UTC')
                    ))
                for key in ('admin', 'admin_range'):
                    events = out[key]['events']
                    admin_events = [e for e in events if e['source'] == 'easywrt-admins']
                    self.assertEqual(len(admin_events), 7, key)
                    self.assertTrue(any(e['action'] == 'Admin account created' for e in admin_events))
                    self.assertTrue(any(e['action'] == 'SSH key added' for e in admin_events))
                    self.assertTrue(any(e['action'] == 'SSH settings updated' for e in admin_events))
                    self.assertTrue(any(e['action'] == 'Admin session signed out' for e in admin_events))
                    self.assertTrue(any(e['action'] == 'Admin account updated' for e in admin_events))
                    self.assertTrue(any(e['action'] == 'WAN up' for e in events))
                    blob = json.dumps(out[key])
                    self.assertNotIn('SecretPw99!', blob)
                    self.assertNotIn('SecretBlob', blob)
                for role in ('network_admin', 'viewer', 'none'):
                    for key in (role, role + '_range'):
                        events = out[key]['events']
                        self.assertEqual([e for e in events if e['source'] == 'easywrt-admins'], [], key)
                        self.assertTrue(any(e['action'] == 'WAN up' for e in events), key)
                        self.assertNotIn('olduser', json.dumps(out[key]), key)
                    self.assertTrue(any(e['action'] == 'Saved event' for e in out[role]['events']), role)


if __name__ == '__main__':
    unittest.main()
