"""Security and packaging invariants for least-privilege RBAC ACL profiles."""
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
ACL_DIR = OVERLAY / 'usr/share/rpcd/acl.d'

NEW_CORE_ACLS = (
    'easywrt-monitoring.json',
    'easywrt-network.json',
    'easywrt-system.json',
    'easywrt-self.json',
)

SECRET_UCI_CONFIGS = {
    'wireless',
    'network',
    'dropbear',
    'uhttpd',
    'acme',
    'ttyd',
    'rpcd',
    'shadow',
}


def load_acl(filename):
    data = json.loads((ACL_DIR / filename).read_text())
    stem = Path(filename).stem
    assert list(data.keys()) == [stem], f'{filename}: unexpected top-level keys {list(data.keys())}'
    return data[stem]


class RbacAclTest(unittest.TestCase):
    def test_all_acl_files_parse_and_match_stem(self):
        for path in sorted(ACL_DIR.glob('*.json')):
            with self.subTest(file=path.name):
                data = json.loads(path.read_text())
                self.assertEqual(list(data.keys()), [path.stem])
                entry = data[path.stem]
                self.assertIsInstance(entry.get('description'), str)
                self.assertTrue(entry['description'].strip())

    def test_monitoring_acl_is_strictly_readonly_without_secrets_or_cgi_io(self):
        acl = load_acl('easywrt-monitoring.json')
        self.assertIn('read', acl)
        self.assertNotIn('write', acl)

        read = acl['read']
        self.assertNotIn('uci', read)
        self.assertNotIn('cgi-io', read)
        self.assertNotIn('cgi-io', json.dumps(acl))

        ubus = read['ubus']
        self.assertNotIn('uci', ubus)
        for forbidden in (
            'easywrt.backup',
            'easywrt.addons',
            'easywrt.update',
            'easywrt.admins',
            'cortex.wan',
            'luci.ddns',
            'luci.upnp',
        ):
            self.assertNotIn(forbidden, ubus)

        self.assertEqual(set(ubus['system']), {'board', 'info'})
        self.assertEqual(set(ubus['network.interface']), {'dump'})
        self.assertEqual(set(ubus['network.device']), {'status'})
        self.assertNotIn('network.wireless', ubus)
        self.assertEqual(set(ubus['cortex.live']), {':subscribe', 'sample', 'history', 'usage'})
        self.assertEqual(set(ubus['cortex.isp']), {'status', 'wans'})
        self.assertEqual(set(ubus['easywrt.sqm']), {'status'})
        self.assertEqual(
            set(ubus['luci-rpc']),
            {'getNetworkDevices', 'getHostHints', 'getDHCPLeases'},
        )
        self.assertEqual(
            set(ubus['luci']),
            {'getBuiltinEthernetPorts', 'getConntrackList', 'getTimezones', 'getLEDs'},
        )
        self.assertEqual(
            set(ubus['iwinfo']),
            {'info', 'assoclist', 'freqlist', 'txpowerlist', 'countrylist'},
        )
        self.assertEqual(set(ubus['cortex.hw']), {'offload', 'hardware', 'processes', 'lldp'})
        self.assertEqual(set(ubus['cortex.health']), {'status'})
        self.assertEqual(set(ubus['easywrt']), {'dependencies', 'health', 'roams'})
        self.assertNotIn('wake', ubus['easywrt'])
        self.assertEqual(set(ubus['cortex.fw']), {'counters'})
        self.assertEqual(set(ubus['file']), {'read', 'list', 'exec'})
        self.assertEqual(set(ubus['cortex.clientid']), {'list', 'history'})
        self.assertEqual(set(ubus['cortex.latency']), {'status', 'history'})
        self.assertEqual(set(ubus['cortex.speedtest']), {'status', 'history', 'get_schedule', 'servers'})
        self.assertEqual(set(ubus['easywrt.timeline']), {'events', 'state', 'changes'})
        self.assertEqual(
            set(ubus['easywrt.analytics']),
            {'status', 'routes', 'lookup', 'flows', 'summary', 'geoip_status'},
        )
        self.assertEqual(set(ubus['easywrt.activity']), {'snapshot', 'uploaded'})
        self.assertEqual(set(ubus['easywrt.cloud']), {'usage', 'summary', 'throughput', 'history_status'})
        self.assertNotIn('status', ubus['easywrt.cloud'])
        self.assertNotIn('throughput_opt', ubus['easywrt.cloud'])
        self.assertEqual(set(ubus['easywrt.logs']), {'events'})
        self.assertEqual(set(ubus['easywrt.wireless']), {'status'})
        self.assertNotIn('network.wireless', ubus)
        self.assertEqual(
            set(ubus['luci-rpc']),
            {'getNetworkDevices', 'getHostHints', 'getDHCPLeases'},
        )

        files = read['file']
        allowed_file_prefixes = (
            '/sys/devices/system/cpu/',
            '/sys/class/net/',
            '/sys/devices/virtual/net/',
            '/sys/devices/',
            '/sbin/ip -',
        )
        for path, perms in files.items():
            self.assertTrue(
                path.startswith(allowed_file_prefixes),
                f'Unexpected file path in monitoring ACL: {path}',
            )
            self.assertNotIn('write', perms)
            self.assertFalse(path.startswith('/etc/'))
            self.assertNotIn('backup', path)
        self.assertNotIn('/sbin/logread', files)
        self.assertIn('/sbin/ip -[46] route show table all', files)

    def test_network_acl_scoped_to_network_configs_and_rpcs(self):
        acl = load_acl('easywrt-network.json')
        expected_uci = {'network', 'dhcp', 'firewall', 'upnpd', 'ddns'}
        self.assertEqual(set(acl['read']['uci']), expected_uci)
        self.assertEqual(set(acl['write']['uci']), expected_uci)
        self.assertNotIn('cgi-io', json.dumps(acl))

        for section in ('read', 'write'):
            for forbidden_uci in ('rpcd', 'dropbear', 'system', 'luci', 'wireless', 'uhttpd', 'acme', 'ttyd'):
                self.assertNotIn(forbidden_uci, acl[section]['uci'])
            ubus = acl[section]['ubus']
            for forbidden_ubus in ('easywrt.addons', 'easywrt.update', 'easywrt.backup', 'easywrt.admins'):
                self.assertNotIn(forbidden_ubus, ubus)

        self.assertEqual(set(acl['read']['ubus']['uci']), {'get', 'changes'})
        self.assertEqual(
            set(acl['write']['ubus']['uci']),
            {'add', 'set', 'delete', 'order', 'rename', 'revert', 'apply', 'confirm'},
        )
        self.assertEqual(set(acl['read']['ubus']['cortex.wan']), {'certs'})
        self.assertEqual(set(acl['write']['ubus']['cortex.wan']), {'mtu_probe', 'rollback_arm', 'rollback_confirm', 'rollback_status', 'rollback_undo'})
        self.assertEqual(
            set(acl['read']['ubus']['luci.ddns']),
            {'get_services_status', 'get_ddns_state', 'get_env'},
        )
        self.assertEqual(set(acl['read']['ubus']['luci.upnp']), {'get_status'})
        self.assertNotIn('file', acl['write'])
        for path, perms in acl['read']['file'].items():
            self.assertTrue(path.startswith('/usr/share/ddns/'), path)
            self.assertTrue(set(perms).issubset({'read', 'list'}))

    def test_system_acl_scoped_to_system_management_and_backups(self):
        acl = load_acl('easywrt-system.json')
        expected_uci = {'system', 'luci'}
        self.assertEqual(set(acl['read']['uci']), expected_uci)
        self.assertEqual(set(acl['write']['uci']), expected_uci)

        for section in ('read', 'write'):
            for forbidden in SECRET_UCI_CONFIGS | {'dhcp', 'firewall'}:
                self.assertNotIn(forbidden, acl[section]['uci'])

        self.assertNotIn('cgi-io', acl['read'])
        self.assertEqual(acl['write']['cgi-io'], {'exec': ['read']})
        self.assertEqual(acl['write']['file'], {'/usr/libexec/easywrt-backup': ['exec']})
        self.assertEqual(set(acl['read']['ubus']['easywrt.update']), {'status'})
        self.assertEqual(set(acl['write']['ubus']['easywrt.update']), {'check', 'install', 'set_auto'})
        self.assertEqual(
            set(acl['read']['ubus']['easywrt.addons']),
            {'inventory', 'mode_review', 'job_status', 'feature_review'},
        )
        self.assertEqual(
            set(acl['write']['ubus']['easywrt.addons']),
            {'mode_apply', 'feature_apply'},
        )
        self.assertEqual(set(acl['write']['ubus']['cortex.isp']), {'set_settings'})
        self.assertEqual(set(acl['read']['ubus']['easywrt.backup']), {'list'})
        self.assertEqual(set(acl['write']['ubus']['easywrt.backup']), {'create', 'download', 'delete', 'inspect', 'restore'})
        self.assertEqual(
            set(acl['write']['ubus']['uci']),
            {'add', 'set', 'delete', 'order', 'rename', 'revert', 'apply', 'confirm'},
        )

    def test_scoped_writers_can_apply_and_confirm_uci_changes(self):
        writers = {'easywrt-network', 'easywrt-system', 'easywrt-wifi', 'easywrt-vpn', 'luci-app-cortex'}
        for name in writers:
            acl = load_acl(name + '.json')
            with self.subTest(name=name):
                write_uci = acl['write']['ubus']['uci']
                self.assertTrue({'apply', 'confirm'}.issubset(write_uci))
                self.assertTrue({'apply', 'confirm'}.isdisjoint(acl['read']['ubus'].get('uci', [])))
        vpn = load_acl('easywrt-vpn.json')
        self.assertEqual(set(vpn['read']['ubus']['uci']), {'get', 'changes'})
        self.assertEqual(set(vpn['write']['ubus']['uci']),
                         {'add', 'set', 'delete', 'order', 'rename', 'revert', 'apply', 'confirm'})

    def test_self_acl_is_minimal_self_service_only(self):
        acl = load_acl('easywrt-self.json')
        self.assertEqual(acl['read'], {'ubus': {'easywrt.admins': ['whoami']}})
        self.assertEqual(acl['write'], {'ubus': {'easywrt.admins': ['change_my_password']}})
        serialized = json.dumps(acl)
        for forbidden in ('uci', 'cgi-io', 'file'):
            self.assertNotIn(f'"{forbidden}"', serialized)

    def test_ssh_rpcs_are_strictly_administrator_only(self):
        ssh_rpcs = {'ssh_get', 'ssh_key_add', 'ssh_key_delete', 'ssh_settings_set'}
        admins_acl = load_acl('easywrt-admins.json')
        self.assertIn('ssh_get', admins_acl['read']['ubus']['easywrt.admins'])
        self.assertTrue({'ssh_key_add', 'ssh_key_delete', 'ssh_settings_set'}.issubset(
            set(admins_acl['write']['ubus']['easywrt.admins'])
        ))
        self.assertNotIn('dropbear', admins_acl['read'].get('uci', []))
        self.assertNotIn('dropbear', admins_acl['write'].get('uci', []))
        for non_admin in ('easywrt-monitoring.json', 'easywrt-network.json', 'easywrt-self.json'):
            raw = (ACL_DIR / non_admin).read_text()
            for method in ssh_rpcs:
                self.assertNotIn(method, raw, f'{non_admin} must not expose {method}')
    def test_activity_and_parental_reads_cover_read_only_pages(self):
        activity = load_acl('easywrt-activity.json')
        self.assertEqual(set(activity['read']['ubus']['easywrt.activity']), {'snapshot', 'uploaded'})
        self.assertEqual(set(activity['write']['ubus']['easywrt.activity']), {'configure'})
        parental = load_acl('easywrt-parental.json')
        self.assertEqual(
            set(parental['read']['ubus']['easywrt.parental']), {'status', 'review'},
        )
        self.assertEqual(set(parental['read']['ubus']['luci-rpc']), {'getDHCPLeases'})
        self.assertEqual(
            set(parental['write']['ubus']['easywrt.parental']),
            {'apply', 'pause', 'resume', 'allow', 'disable', 'recover'},
        )

    def test_wifi_acl_grants_safe_wireless_status_for_data_helper(self):
        acl = load_acl('easywrt-wifi.json')
        self.assertEqual(set(acl['read']['ubus']['easywrt.wireless']), {'status'})
        self.assertNotIn('write', acl['read'])

    def test_legacy_luci_app_cortex_acl_preserved(self):
        acl = load_acl('luci-app-cortex.json')
        self.assertIn('read', acl)
        self.assertIn('write', acl)
        self.assertEqual(acl['read']['cgi-io'], ['exec'])
        self.assertIn('network', acl['read']['uci'])
        self.assertIn('system', acl['write']['uci'])
        self.assertIn('cortex.live', acl['read']['ubus'])
        self.assertEqual(acl['write']['file'], {'/usr/libexec/easywrt-backup': ['exec']})
        self.assertEqual(set(acl['read']['ubus']['easywrt.wireless']), {'status'})
        self.assertEqual(set(acl['read']['ubus']['easywrt.logs']), {'read', 'events'})

    def test_core_menu_routes_use_scoped_profiles(self):
        menu = json.loads((OVERLAY / 'usr/share/luci/menu.d/easywrt.json').read_text())
        expected = {
            'admin/status/easywrt': ['easywrt-monitoring'],
            'admin/dashboard': ['easywrt-monitoring'],
            'admin/topology': ['easywrt-monitoring'],
            'admin/devices': ['easywrt-monitoring'],
            'admin/clients': ['easywrt-monitoring'],
            'admin/timeline': ['easywrt-monitoring', 'easywrt-timeline'],
            'admin/ports': ['easywrt-monitoring'],
            'admin/hardware': ['easywrt-monitoring'],
            'admin/insights': ['easywrt-monitoring'],
            'admin/status/logs/events': ['easywrt-monitoring'],
            'admin/settings/overview': ['easywrt-network'],
            'admin/settings/networks': ['easywrt-network'],
            'admin/settings/internet': ['easywrt-network'],
            'admin/settings/multiwan': ['easywrt-network'],
            'admin/settings/security': ['easywrt-network'],
            'admin/settings/policy/zones': ['easywrt-network'],
            'admin/settings/policy/objects': ['easywrt-network'],
            'admin/settings/policy/table': ['easywrt-network'],
            'admin/settings/policy/routing': ['easywrt-network'],
            'admin/settings/policy/policies': ['easywrt-network'],
            'admin/settings/management': ['easywrt-system'],
            'admin/settings/system': ['easywrt-system'],
        }
        self.assertEqual(set(menu), set(expected) | {'admin/settings', 'admin/settings/policy'})
        for route, groups in expected.items():
            with self.subTest(route=route):
                self.assertEqual(menu[route]['depends']['acl'], groups)
        for route in ('admin/settings', 'admin/settings/policy'):
            self.assertNotIn('depends', menu[route], route)


    def test_all_menu_nodes_use_scoped_groups_and_roles_match(self):
        menu = {}
        for path in sorted((OVERLAY / 'usr/share/luci/menu.d').glob('*.json')):
            menu.update(json.loads(path.read_text()))
        leaf = {k: v for k, v in menu.items() if v.get('action', {}).get('type') != 'firstchild'}
        for route, node in menu.items():
            with self.subTest(route=route):
                self.assertNotIn('luci-app-cortex', node.get('depends', {}).get('acl', []))
        for route, node in leaf.items():
            self.assertTrue(node.get('depends', {}).get('acl'), route)

        def visible(groups):
            if '*' in groups:
                return set(leaf)
            return {route for route, node in leaf.items()
                    if set(node['depends']['acl']).issubset(groups)}

        monitoring = {'admin/status/easywrt', 'admin/dashboard', 'admin/topology',
                      'admin/devices', 'admin/clients', 'admin/ports', 'admin/hardware',
                      'admin/insights', 'admin/status/logs/events'}
        viewer = monitoring | {'admin/timeline'}
        network = (monitoring | {'admin/timeline', 'admin/settings/overview',
                   'admin/settings/networks', 'admin/settings/internet', 'admin/settings/multiwan',
                   'admin/settings/security', 'admin/settings/policy/zones',
                   'admin/settings/policy/objects', 'admin/settings/policy/table',
                   'admin/settings/policy/routing', 'admin/settings/policy/policies',
                   'admin/settings/protection', 'admin/wifi',
                   'admin/wifi/chanai', 'admin/settings/wifi', 'admin/channels',
                   'admin/settings/wifi/chanai', 'admin/settings/activity',
                   'admin/settings/accesspoints', 'admin/settings/profiles',
                   'admin/settings/notify', 'admin/settings/vpn'})
        viewer_groups = {'easywrt-self', 'easywrt-monitoring', 'easywrt-timeline',
                         'easywrt-history', 'easywrt-traffic',
                         'cortex-clientid', 'cortex-latency', 'cortex-multiwan',
                         'cortex-speedtest', 'luci-base'}
        network_groups = {'easywrt-self', 'easywrt-monitoring', 'easywrt-network',
                          'easywrt-wifi', 'easywrt-vpn', 'easywrt-sqm', 'easywrt-aps',
                          'easywrt-profiles', 'easywrt-protection', 'easywrt-timeline',
                          'easywrt-activity', 'easywrt-analytics', 'easywrt-history',
                          'easywrt-traffic', 'easywrt-notify',
                          'cortex-chanai', 'cortex-clientid',
                          'cortex-latency', 'cortex-multiwan', 'cortex-speedtest',
                          'luci-base'}
        self.assertEqual(visible(viewer_groups), viewer)
        self.assertEqual(visible(network_groups), network)
        self.assertEqual(visible({'*'}), set(leaf))
        self.assertIn('admin/settings/addons', visible({'*'}) - network)
        self.assertIn('admin/settings/storage', visible({'*'}) - network)
        self.assertIn('admin/settings/parental', visible({'*'}) - network)

    def test_migrated_legacy_login_sees_exactly_its_old_pages(self):
        menu = {}
        for path in sorted((OVERLAY / 'usr/share/luci/menu.d').glob('*.json')):
            menu.update(json.loads(path.read_text()))
        leaf = {k: v for k, v in menu.items() if v.get('action', {}).get('type') != 'firstchild'}
        old_cortex_only = {
            'admin/clients', 'admin/dashboard', 'admin/devices', 'admin/hardware', 'admin/insights', 'admin/ports',
            'admin/settings/internet', 'admin/settings/multiwan', 'admin/settings/management', 'admin/settings/networks',
            'admin/settings/overview', 'admin/settings/policy/objects',
            'admin/settings/policy/policies', 'admin/settings/policy/routing',
            'admin/settings/policy/table', 'admin/settings/policy/zones',
            'admin/settings/security', 'admin/settings/system', 'admin/status/easywrt',
            'admin/status/logs/events', 'admin/topology',
        }
        migrated = {'easywrt-monitoring', 'easywrt-network', 'easywrt-system'}
        visible = {route for route, node in leaf.items()
                   if set(node['depends']['acl']).issubset(migrated)}
        self.assertEqual(visible, old_cortex_only)

    def test_menu_acl_migration_preserves_existing_logins(self):
        script = OVERLAY / 'etc/uci-defaults/97-easywrt-menu-acl'
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            state = {
                'sections': {
                    'root': {'type': 'login', 'options': {'username': 'root', 'password': '$p$root'},
                             'read': ['*'], 'write': ['*']},
                    'legacy': {'type': 'login', 'options': {'username': 'legacy', 'password': 'x', 'other': 'keep'},
                               'read': ['custom-before', 'luci-app-cortex', 'custom-after'],
                               'write': ['luci-app-cortex']},
                    'glob': {'type': 'login', 'options': {'username': 'glob'},
                             'read': ['luci-app-*', 'unknown'], 'write': ['luci-app-c*', 'easywrt-vpn']},
                    'other': {'type': 'login', 'options': {'username': 'other'},
                              'read': ['luci-app-other'], 'write': ['luci-app-other']},
                    'readonly': {'type': 'login', 'options': {'username': 'readonly'},
                                 'read': ['luci-app-cortex'], 'write': []},
                    'denied_legacy': {'type': 'login', 'options': {'username': 'denied_legacy'},
                                      'read': ['!luci-app-*', 'luci-app-cortex'], 'write': []},
                    'excluded_group': {'type': 'login', 'options': {'username': 'excluded_group'},
                                       'read': ['luci-app-cortex', '!easywrt-system'], 'write': []},
                    'excluded_all': {'type': 'login', 'options': {'username': 'excluded_all'},
                                     'read': ['luci-app-cortex', '!easywrt-*'], 'write': []},
                    'glob_group': {'type': 'login', 'options': {'username': 'glob_group'},
                                   'read': ['luci-app-cortex', 'easywrt-*'], 'write': []},
                    'plain_option': {'type': 'login', 'options': {'username': 'plain_option'},
                                     'read': 'luci-app-cortex', 'write': []},
                    'negated_space': {'type': 'login', 'options': {'username': 'negated_space'},
                                      'read': ['luci-app-cortex', '! luci-app-cortex'], 'write': []},
                    'excluded_group_space': {'type': 'login', 'options': {'username': 'excluded_group_space'},
                                             'read': ['luci-app-cortex', '! easywrt-system'], 'write': []},
                },
                'commits': 0,
            }
            state_path = tmp_path / 'state.json'
            state_path.write_text(json.dumps(state))
            lib = tmp_path / 'ucimod'
            lib.mkdir()
            (lib / 'uci.uc').write_text("""import * as fs from 'fs';
export function cursor() {
	const path = getenv('UCI_STATE');
	let data = json(fs.readfile(path));
	let local = false;
	return {
		foreach(cfg, stype, cb) {
			if (cfg != 'rpcd') return;
			for (let name, sec in data.sections) {
				if (sec.type != stype) continue;
				let obj = { '.name': name, '.type': sec.type };
				for (let k, v in sec.options) obj[k] = v;
				if (sec.read != null) obj.read = sec.read;
				if (sec.write != null) obj.write = sec.write;
				cb(obj);
			}
		},
		set(cfg, sec, key, val) {
			data.sections[sec][key] = val;
			local = true;
			return true;
		},
		changes(cfg) {
			if (local) return { pending: true };
			if (cfg == 'rpcd') {
				for (let p in data.pending ?? [])
					if (p == 'rpcd') return { pending: true };
			}
			return {};
		},
		commit(cfg) {
			data.commits = (data.commits ?? 0) + 1;
			if (data.pending) data.pending = [];
			fs.writefile(path, sprintf('%J', data));
			return true;
		}
	};
}
""")
            ucode = next((p for p in (ROOT / '.work').glob('ctest*/ucode')
                          if p.is_file() and (p.parent / 'fs.so').exists()), None)
            if ucode is None:
                import shutil
                found = shutil.which('ucode')
                self.assertIsNotNone(found, 'ucode binary not found')
                ucode = Path(found)
            env = dict(__import__('os').environ)
            env['UCI_STATE'] = str(state_path)
            # Run it as OpenWrt's boot script does: sourced by sh, with ucode in PATH.
            shim = tmp_path / 'bin/ucode'
            shim.parent.mkdir()
            shim.write_text(f'#!/bin/sh\nexec "{ucode}" -L "{ucode.parent}/*.so" -L "{lib}" "$@"\n')
            shim.chmod(0o755)
            env['PATH'] = f"{shim.parent}:{env['PATH']}"
            cmd = ['/bin/sh', '-c', f'( . "{script}" )']
            subprocess.run(cmd, check=True, env=env)
            first = json.loads(state_path.read_text())
            subprocess.run(cmd, check=True, env=env)
            second = json.loads(state_path.read_text())
            self.assertEqual(first, second)
            self.assertEqual(second['commits'], 1)
            sections = second['sections']
            self.assertEqual(sections['root']['read'], ['*'])
            self.assertEqual(sections['root']['write'], ['*'])
            legacy = sections['legacy']
            self.assertEqual(legacy['options'], {'username': 'legacy', 'password': 'x', 'other': 'keep'})
            expected = ['easywrt-monitoring', 'easywrt-network', 'easywrt-system']
            self.assertEqual(legacy['read'], ['custom-before', 'luci-app-cortex', 'custom-after'] + expected)
            self.assertEqual(legacy['write'], ['luci-app-cortex'] + expected)
            self.assertEqual(sections['readonly']['read'], ['luci-app-cortex'] + expected)
            self.assertEqual(sections['readonly']['write'], [])
            self.assertEqual(sections['denied_legacy'], state['sections']['denied_legacy'])
            self.assertEqual(sections['excluded_group']['read'], ['luci-app-cortex', '!easywrt-system',
                                                                   'easywrt-monitoring', 'easywrt-network'])
            self.assertEqual(sections['excluded_all'], state['sections']['excluded_all'])
            self.assertEqual(sections['glob_group'], state['sections']['glob_group'])
            glob = sections['glob']
            self.assertEqual(glob['read'], ['luci-app-*', 'unknown'] + expected)
            self.assertEqual(glob['write'], ['luci-app-c*', 'easywrt-vpn'] + expected)
            self.assertEqual(sections['other'], state['sections']['other'])
            self.assertEqual(sections['plain_option'], state['sections']['plain_option'])
            self.assertEqual(sections['negated_space'], state['sections']['negated_space'])
            self.assertEqual(sections['excluded_group_space']['read'],
                             ['luci-app-cortex', '! easywrt-system',
                              'easywrt-monitoring', 'easywrt-network'])

    def test_menu_acl_migration_commits_pending_groups_on_retry(self):
        script = OVERLAY / 'etc/uci-defaults/97-easywrt-menu-acl'
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            groups = ['easywrt-monitoring', 'easywrt-network', 'easywrt-system']
            state = {
                'sections': {
                    'legacy': {'type': 'login', 'options': {'username': 'legacy'},
                               'read': ['luci-app-cortex'] + groups, 'write': []},
                },
                'commits': 0,
                'pending': ['rpcd'],
            }
            state_path = tmp_path / 'state.json'
            state_path.write_text(json.dumps(state))
            lib = tmp_path / 'ucimod'
            lib.mkdir()
            (lib / 'uci.uc').write_text("""import * as fs from 'fs';
export function cursor() {
	const path = getenv('UCI_STATE');
	let data = json(fs.readfile(path));
	let local = false;
	return {
		foreach(cfg, stype, cb) {
			if (cfg != 'rpcd') return;
			for (let name, sec in data.sections) {
				if (sec.type != stype) continue;
				let obj = { '.name': name, '.type': sec.type };
				for (let k, v in sec.options) obj[k] = v;
				if (sec.read != null) obj.read = sec.read;
				if (sec.write != null) obj.write = sec.write;
				cb(obj);
			}
		},
		set(cfg, sec, key, val) {
			data.sections[sec][key] = val;
			local = true;
			return true;
		},
		changes(cfg) {
			if (local) return { pending: true };
			if (cfg == 'rpcd') {
				for (let p in data.pending ?? [])
					if (p == 'rpcd') return { pending: true };
			}
			return {};
		},
		commit(cfg) {
			data.commits = (data.commits ?? 0) + 1;
			if (data.pending) data.pending = [];
			fs.writefile(path, sprintf('%J', data));
			return true;
		}
	};
}
""")
            ucode = next((p for p in (ROOT / '.work').glob('ctest*/ucode')
                          if p.is_file() and (p.parent / 'fs.so').exists()), None)
            if ucode is None:
                import shutil
                found = shutil.which('ucode')
                self.assertIsNotNone(found, 'ucode binary not found')
                ucode = Path(found)
            env = dict(__import__('os').environ)
            env['UCI_STATE'] = str(state_path)
            # Run it as OpenWrt's boot script does: sourced by sh, with ucode in PATH.
            shim = tmp_path / 'bin/ucode'
            shim.parent.mkdir()
            shim.write_text(f'#!/bin/sh\nexec "{ucode}" -L "{ucode.parent}/*.so" -L "{lib}" "$@"\n')
            shim.chmod(0o755)
            env['PATH'] = f"{shim.parent}:{env['PATH']}"
            cmd = ['/bin/sh', '-c', f'( . "{script}" )']
            subprocess.run(cmd, check=True, env=env)
            first = json.loads(state_path.read_text())
            subprocess.run(cmd, check=True, env=env)
            second = json.loads(state_path.read_text())
            self.assertEqual(first['commits'], 1)
            self.assertEqual(first['pending'], [])
            self.assertEqual(first, second)

    def test_activation_runs_menu_migration_before_refreshing_caches(self):
        for rel in ('packaging/activate.sh', 'packaging/pilot/activate.sh'):
            with self.subTest(script=rel):
                text = (ROOT / rel).read_text()
                self.assertIn('97-easywrt-menu-acl', text)
                self.assertIn('99-easywrt', text)
                self.assertLess(text.index('97-easywrt-menu-acl'), text.index('99-easywrt'))
                self.assertLess(text.index('99-easywrt'), text.index('luci-indexcache'))
                self.assertIn('/etc/init.d/rpcd', text)

    def test_new_acls_are_owned_by_core_package(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            subprocess.run(
                [sys.executable, 'packaging/build-pilot.py', '--output', str(out)],
                cwd=ROOT,
                check=True,
                capture_output=True,
            )
            with tarfile.open(out / 'easywrt-core-files.tar.gz') as archive:
                core_files = {m.name for m in archive if m.isfile()}
            for name in NEW_CORE_ACLS + ('luci-app-cortex.json',):
                rel = f'usr/share/rpcd/acl.d/{name}'
                self.assertIn(rel, core_files, f'{rel} must be owned by core')
            for tar_path in out.glob('easywrt-*-files.tar.gz'):
                if tar_path.name == 'easywrt-core-files.tar.gz':
                    continue
                with tarfile.open(tar_path) as archive:
                    names = {m.name for m in archive if m.isfile()}
                for name in NEW_CORE_ACLS:
                    self.assertNotIn(f'usr/share/rpcd/acl.d/{name}', names, tar_path.name)


if __name__ == '__main__':
    unittest.main()
