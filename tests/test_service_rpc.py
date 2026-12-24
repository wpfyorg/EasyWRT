"""Service lifecycle RPC: validation, lazy modules, detached jobs and ACLs."""
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import time
import unittest

from tests.test_addons_ops import Fixture, BINS, FAKE_UCI
from tests.test_usteer_lifecycle import FAKE_CURSOR

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
OWNERSHIP = OVERLAY / 'usr/share/ucode/cortex/service_ownership.uc'
ADGUARD = OVERLAY / 'usr/share/ucode/cortex/adguard_lifecycle.uc'
USTEER = OVERLAY / 'usr/share/ucode/cortex/usteer_lifecycle.uc'
ACL = OVERLAY / 'usr/share/rpcd/acl.d/easywrt-addons.json'

ADGUARD_CONFIG = (
    'http:\n  address: 127.0.0.1:3081\nusers:\n  - name: admin\n'
    '    password: $2a$10$' + 'A' * 53 + '\ndns:\n  port: 53\n'
    '  upstream_dns:\n    - https://dns.example/dns-query\n'
    'filtering:\n  protection_enabled: true\n  filtering_enabled: true\n')


def rewrite(src, mapping):
    ordered = sorted(mapping.items(), key=lambda kv: -len(kv[0]))
    for i, (old, _) in enumerate(ordered):
        src = src.replace(old, f'__EWPATH_{i}__')
    for i, (_, new) in enumerate(ordered):
        src = src.replace(f'__EWPATH_{i}__', new)
    return src


class ServiceFixture(Fixture):
    """Add-on fixture with isolated service lifecycle modules and paths."""

    def __init__(self, tmp):
        super().__init__(tmp)
        self.etc.mkdir(parents=True, exist_ok=True)
        self.adguard_config = self.etc / 'adguardhome/adguardhome.yaml'
        self.adguard_init = self.etc / 'init.d/adguardhome'
        self.adguard_bin = self.tmp / 'usr/bin/AdGuardHome'
        self.adguard_access = self.etc / 'easywrt-protection/access.json'
        self.adguard_lock = self.etc / 'easywrt-protection/.account-lock'
        self.usteer_config = self.config / 'usteer'
        self.usteer_init = self.etc / 'init.d/usteer'
        self.usteer_bin = self.tmp / 'usr/sbin/usteer'
        for d in (self.adguard_config.parent, self.adguard_access.parent,
                  self.etc / 'init.d', self.tmp / 'usr/bin', self.tmp / 'usr/sbin',
                  self.tmp / 'usr/libexec', self.tmp / 'var/lock', self.tmp / 'rc.d'):
            d.mkdir(parents=True, exist_ok=True)
        feed = self.etc / 'apk/repositories'
        feed.parent.mkdir(parents=True, exist_ok=True)
        feed.write_text('https://downloads.openwrt.org/releases/25.12.6/packages/x86_64/base\n')
        helper = self.usr_libexec / 'easywrt-adguard-account'
        helper.write_text('#!/bin/sh\nexit 1\n')
        helper.chmod(0o755)
        self.mod = self.tmp / 'mod'
        (self.mod / 'cortex').mkdir(parents=True, exist_ok=True)
        self.dns_state = self.tmp / 'dns-state.json'
        self.dns_state.write_text(json.dumps({'owned': False, 'prior': 'dhcp', 'known': True}))
        self.write_modules()

    def ownership_paths(self):
        return {
            '/etc/easywrt/service-ownership.json': str(self.etc / 'easywrt/service-ownership.json'),
            '/etc/easywrt/backups': str(self.etc / 'easywrt/backups'),
            '/etc/easywrt/transactions': str(self.etc / 'easywrt/transactions'),
            '/etc/config/': str(self.config) + '/',
            '/etc/adguardhome/': str(self.adguard_config.parent) + '/',
            '/etc/easywrt-protection': str(self.adguard_access.parent),
            '/etc/init.d/adguardhome': str(self.adguard_init),
            '/usr/bin/AdGuardHome': str(self.adguard_bin),
            '/etc/init.d/usteer': str(self.usteer_init),
            '/usr/sbin/usteer': str(self.usteer_bin),
        }

    def write_modules(self):
        own = rewrite(OWNERSHIP.read_text(), self.ownership_paths())
        (self.mod / 'cortex/service_ownership.uc').write_text(own)
        dns = f'''import * as fs from 'fs';
const PATH = {str(self.dns_state)!r};
function read() {{ try {{ return json(fs.readfile(PATH, 65536)); }} catch (e) {{ return {{}}; }} }}
function save(d) {{ fs.writefile(PATH, sprintf('%J', d)); }}
export function detect() {{ return read(); }}
export function plan_enable() {{ return {{ ok: true, will_change: true, steps: ['route DNS'], blockers: [] }}; }}
export function capture_and_apply() {{
  let d = read();
  if (d.fail_enable) return {{ ok: false, error: 'dns_failed' }};
  d.owned = true; d.current = 'adguard'; save(d);
  return {{ ok: true }};
}}
export function verify() {{
  let d = read();
  return d.verify === false ? {{ ok: false, error: 'verify' }} : {{ ok: true }};
}}
export function plan_restore() {{
  let d = read();
  return {{ ok: true, known: d.known !== false, will_change: !!d.owned, blockers: [] }};
}}
export function restore_prior() {{
  let d = read();
  if (d.fail_restore) return {{ ok: false, error: 'restore' }};
  d.owned = false; d.current = d.prior || 'dhcp'; save(d);
  return {{ ok: true }};
}}
'''
        (self.mod / 'cortex/dns_lifecycle.uc').write_text(dns)
        self.write_adguard_module()
        self.write_usteer_module()

    def write_adguard_module(self):
        mapping = self.ownership_paths()
        mapping.update({
            '/etc/adguardhome/adguardhome.yaml': str(self.adguard_config),
            '/etc/adguardhome': str(self.adguard_config.parent),
            '/etc/easywrt-protection/access.json': str(self.adguard_access),
            '/etc/easywrt-protection/': str(self.adguard_access.parent) + '/',
            '/usr/libexec/easywrt-adguard-account': str(self.usr_libexec / 'easywrt-adguard-account'),
            '/usr/libexec/package-manager-call': str(self.usr_libexec / 'package-manager-call'),
            '/usr/bin/apk': str(self.apk),
            '/bin/apk': str(self.missing),
            '/bin/opkg': str(self.opkg),
            '/usr/bin/opkg': str(self.missing),
            '/bin/df': str(self.df),
            '/etc/apk/repositories': str(self.etc / 'apk/repositories'),
            '/etc/opkg/distfeeds.conf': str(self.etc / 'opkg/distfeeds.conf'),
            '/etc/easywrt/offline': str(self.offline),
            '/var/lock/easywrt-adguard.lock': str(self.tmp / 'var/lock/easywrt-adguard.lock'),
            '/etc/rc.d/': str(self.tmp / 'rc.d') + '/',
            '/etc/config/': str(self.config) + '/',
        })
        src = rewrite(ADGUARD.read_text(), mapping)
        src = src.replace('dir.uid != 0', f'dir.uid != {os.getuid()}')
        src = src.replace('st.uid != 0', f'st.uid != {os.getuid()}')
        (self.mod / 'cortex/adguard_lifecycle.uc').write_text(src)

    def write_usteer_module(self):
        mapping = self.ownership_paths()
        mapping.update({
            '/etc/config/usteer': str(self.usteer_config),
            '/etc/config/wireless': str(self.config / 'wireless'),
            '/etc/config': str(self.config),
            '/etc/init.d/usteer': str(self.usteer_init),
            '/etc/easywrt/offline': str(self.offline),
            '/overlay': str(self.overlay),
            '/tmp': str(self.tmpdir),
            '/sbin/wifi': str(self.tmp / 'sbin/wifi'),
            '/usr/bin/apk': str(self.apk),
            '/bin/apk': str(self.missing),
            '/bin/opkg': str(self.opkg),
            '/usr/bin/opkg': str(self.missing),
            '/bin/df': str(self.df),
            '/usr/bin/df': str(self.missing),
        })
        src = rewrite(USTEER.read_text(), mapping)
        src = src.replace("import { cursor } from 'uci';", FAKE_CURSOR)
        (self.mod / 'cortex/usteer_lifecycle.uc').write_text(src)

    def write_stub_adguard(self):
        (self.mod / 'cortex/adguard_lifecycle.uc').write_text("""'use strict';
export function detect() {
	return { ownership: { mode: 'managed', origin: 'new' },
		detected: { present: true }, ready: false, setup: true };
}
export function review(action, choice, options) {
	return { ok: true, service: 'adguard', action: action, choice: choice,
		ownership: { mode: 'managed', origin: 'new' }, detected: { present: true },
		steps: [ { action: 'package_install', detail: 'Install package' },
			{ action: 'enable_dns', detail: 'Enable DNS' } ],
		blockers: [], warnings: [], can_apply: true, reason: null, requires_confirm: true };
}
export function apply(action, choice, options) {
	if (options.confirm !== true)
		return { ok: false, error: 'confirmation_required', reason: 'Confirm.',
			blockers: [], warnings: [], ownership: { mode: 'managed', origin: 'new' },
			result: null, dns: null, steps: [], partial: false };
	if (action == 'purge') {
		if (options.confirm_purge !== true)
			return { ok: false, error: 'purge_confirmation_required', reason: 'Confirm purge.',
				blockers: [], warnings: [], ownership: { mode: 'managed', origin: 'new' },
				result: null, dns: null, steps: [], partial: false };
		return { ok: true, error: null, reason: null, blockers: [], warnings: [],
			ownership: { mode: 'managed', origin: 'new' }, result: { purged: true },
			dns: { change: false }, steps: [ { action: 'purge_data', ok: true } ], partial: false };
	}
	return { ok: false, error: 'dns_enable', reason: 'DNS changes failed.',
		blockers: [ 'DNS changes failed.' ], warnings: [],
		ownership: { mode: 'managed', origin: 'new' }, result: null,
		dns: { change: false },
		steps: [ { action: 'package_install', ok: true },
			{ action: 'enable_dns', ok: false, detail: 'DNS changes failed.' } ],
		partial: true };
}
""")

    def write_script(self, exe):
        script = self.tmp / 'addons.uc'
        fd, tmp = tempfile.mkstemp(dir=script.parent, prefix='addons.uc.', suffix='.tmp')
        try:
            with os.fdopen(fd, 'w') as handle:
                handle.write(self.source())
            os.replace(tmp, script)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        self.job_helper.write_text(
            '#!/bin/sh\n'
            f'exec {shlex.quote(str(exe))} -L {shlex.quote(str(exe.parent / "*.so"))} '
            f'-L {shlex.quote(str(self.mod / "*.uc"))} '
            f'{shlex.quote(str(script))} __run_job "$1" </dev/null >/dev/null 2>&1\n')
        self.job_helper.chmod(0o700)

    def invoke(self, exe, method, args, timeout=30):
        script = self.tmp / 'addons.uc'
        cmd = [str(exe), '-L', str(exe.parent / '*.so'),
               '-L', str(self.mod / '*.uc'), str(script), method, json.dumps(args)]
        with tempfile.TemporaryFile(mode='w+', encoding='utf-8') as out_f, \
                tempfile.TemporaryFile(mode='w+', encoding='utf-8') as err_f:
            try:
                result = subprocess.run(cmd, stdout=out_f, stderr=err_f, timeout=timeout)
            except subprocess.TimeoutExpired as e:
                out_f.seek(0)
                err_f.seek(0)
                raise AssertionError(
                    f'addons {method} timed out after {timeout}s\n'
                    f'stdout:\n{out_f.read()}\nstderr:\n{err_f.read()}') from e
            out_f.seek(0)
            err_f.seek(0)
            stdout = out_f.read()
            stderr = err_f.read()
        if result.returncode != 0:
            raise AssertionError(
                f'addons {method} failed with status {result.returncode}\n'
                f'stdout:\n{stdout}\nstderr:\n{stderr}')
        return json.loads(stdout)


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class ServiceRpcTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.fx = ServiceFixture(self.tmp)
        self.exe = BINS[-1]

    def tearDown(self):
        for p in (self.fx.config, self.fx.lock_parent, self.fx.addons_dir,
                  self.fx.adguard_access.parent, self.fx.adguard_config.parent):
            try:
                p.chmod(0o755)
            except OSError:
                pass
        self.fx.close()
        self.folder.cleanup()

    def wait_job(self, job_id, timeout=10, method='job_status'):
        deadline = time.monotonic() + timeout
        while True:
            status = self.fx.invoke(self.exe, method, {'id': job_id}, timeout=5)
            if status.get('done'):
                return status
            if time.monotonic() >= deadline:
                self.fail(f'job {job_id} did not finish: {status}')
            time.sleep(0.02)

    def call(self, method, **args):
        self.fx.write_script(self.exe)
        return self.fx.invoke(self.exe, method, args)

    def test_acl_grants_only_service_methods_and_keeps_existing(self):
        acl = json.loads(ACL.read_text())['easywrt-addons']
        read = acl['read']['ubus']['easywrt.addons']
        write = acl['write']['ubus']['easywrt.addons']
        for name in ('inventory', 'review', 'mode_review', 'job_status', 'adguard_service_state', 'onboarding'):
            self.assertIn(name, read)
        for name in ('apply', 'mode_apply', 'onboarding_save'):
            self.assertIn(name, write)
        for name in ('service_state', 'service_review'):
            self.assertNotIn(name, read)
        self.assertNotIn('service_apply', write)
        self.assertFalse(set(read) & set(write))
        self.assertNotIn('file', acl)
        self.assertNotIn('exec', acl)
        self.assertNotIn('uci', acl)

    def test_scoped_acls_separate_roles_without_broad_access(self):
        protection = json.loads(
            (OVERLAY / 'usr/share/rpcd/acl.d/easywrt-protection.json').read_text()
        )['easywrt-protection']
        profiles = json.loads(
            (OVERLAY / 'usr/share/rpcd/acl.d/easywrt-profiles.json').read_text()
        )['easywrt-profiles']
        self.assertEqual(protection['read']['ubus']['easywrt.protection'], ['engine'])
        self.assertEqual(protection['read']['ubus']['easywrt.addons'], [
            'adguard_service_state', 'adguard_service_review', 'adguard_job_status'])
        self.assertEqual(protection['write']['ubus']['easywrt.protection'], [
            'snapshot', 'configure', 'toggle', 'pair', 'unpair'])
        self.assertEqual(protection['write']['ubus']['easywrt.addons'], ['adguard_service_apply'])
        self.assertEqual(profiles['read']['ubus']['easywrt.addons'], [
            'usteer_service_state', 'usteer_service_review', 'usteer_job_status'])
        self.assertEqual(profiles['write']['ubus'], {
            'easywrt.addons': ['usteer_service_apply']})

        def grants(group, mode, obj):
            return set(group.get(mode, {}).get('ubus', {}).get(obj, []))

        p_read, p_write = grants(protection, 'read', 'easywrt.addons'), grants(protection, 'write', 'easywrt.addons')
        u_read, u_write = grants(profiles, 'read', 'easywrt.addons'), grants(profiles, 'write', 'easywrt.addons')
        for generic in ('service_state', 'service_review', 'job_status', 'service_apply'):
            self.assertNotIn(generic, p_read | p_write | u_read | u_write)
        self.assertFalse({m for m in p_read | p_write if m.startswith('usteer_')})
        self.assertFalse({m for m in u_read | u_write if m.startswith('adguard_')})
        self.assertNotIn('file', protection)
        self.assertNotIn('exec', protection)
        self.assertNotIn('exec', profiles)
        for acl in (protection, profiles):
            for mode in ('read', 'write'):
                self.assertNotIn('exec', acl.get(mode, {}))

        for menu_name, acl_group in (('easywrt-adguard.json', 'easywrt-protection'),
                                     ('easywrt-usteer.json', 'easywrt-profiles')):
            menu = json.loads((OVERLAY / 'usr/share/luci/menu.d' / menu_name).read_text())
            route = next(iter(menu.values()))
            self.assertEqual(route['depends']['acl'], ['luci-app-cortex', acl_group])
            self.assertTrue((OVERLAY / 'usr/share/rpcd/acl.d' / (acl_group + '.json')).is_file())

    def test_service_state_validation_lazy_missing_module_and_core_only(self):
        bad = self.call('service_state', service='bogus')
        self.assertFalse(bad['ok'])
        self.assertEqual(bad['error'], 'invalid_service')

        fresh = self.call('service_state', service='adguard')
        self.assertTrue(fresh['ok'], fresh)
        self.assertEqual(fresh['service'], 'adguard')
        self.assertEqual(fresh['ownership']['mode'], 'none')
        self.assertFalse(fresh['detected']['present'])
        self.assertTrue(fresh['setup'])
        self.assertFalse(fresh['ready'])
        self.assertIsNone(fresh['transaction'])
        self.assertIsNone(fresh['job'])

        usteer = self.call('service_state', service='usteer')
        self.assertTrue(usteer['ok'], usteer)
        self.assertEqual(usteer['ownership']['mode'], 'unknown')
        self.assertTrue(usteer['setup'])
        self.assertFalse(usteer['ready'])

        (self.fx.mod / 'cortex/usteer_lifecycle.uc').unlink()
        missing = self.call('service_state', service='usteer')
        self.assertFalse(missing['ok'])
        self.assertEqual(missing['error'], 'unavailable')
        self.assertIn('uSteer', missing['reason'])
        review = self.call('service_review', service='usteer', action='install',
                           choice=None, options={})
        self.assertFalse(review['ok'])
        self.assertEqual(review['error'], 'unavailable')
        apply = self.call('service_apply', service='usteer', action='install',
                          choice=None, options={}, confirm=True)
        self.assertFalse(apply['ok'])
        self.assertEqual(apply['error'], 'unavailable')
        self.assertTrue(apply['blockers'])
        self.assertFalse(self.fx.lock_dir.exists())
        self.assertFalse(self.fx.jobs_dir.exists() and any(self.fx.jobs_dir.iterdir()))

        (self.fx.mod / 'cortex/adguard_lifecycle.uc').unlink()
        inventory = self.fx.run(self.exe, 'inventory')
        self.assertIn('packages', inventory)
        missing_ad = self.call('service_state', service='adguard')
        self.assertEqual(missing_ad['error'], 'unavailable')

    def test_service_review_validation_allowlists_and_plans(self):
        cases = [
            ({'service': 'nope', 'action': 'install'}, 'invalid_service'),
            ({'service': 'adguard', 'action': 'configure'}, 'invalid_action'),
            ({'service': 'usteer', 'action': 'purge'}, 'invalid_action'),
            ({'service': 'adguard', 'action': 'install', 'choice': 'external'}, 'invalid_choice'),
            ({'service': 'adguard', 'action': 'import', 'choice': 'connect'}, 'invalid_choice'),
            ({'service': 'adguard', 'action': 'remove', 'choice': 'new'}, 'invalid_choice'),
            ({'service': 'adguard', 'action': 'connect', 'choice': 'managed'}, 'invalid_choice'),
            ({'service': 'adguard', 'action': 'install', 'options': {'path': '/tmp/x'}}, 'invalid_options'),
            ({'service': 'adguard', 'action': 'install', 'options': {'package': 'x'}}, 'invalid_options'),
            ({'service': 'adguard', 'action': 'connect',
              'options': {'user': 'a', 'password': 'b'}}, 'invalid_options'),
            ({'service': 'adguard', 'action': 'purge',
              'options': {'confirm_purge': 'yes'}}, 'invalid_options'),
            ({'service': 'adguard', 'action': 'restore',
              'options': {'snapshot': '../escape'}}, 'invalid_options'),
            ({'service': 'adguard', 'action': 'remove',
              'options': {'fallback': 1}}, 'invalid_options'),
            ({'service': 'usteer', 'action': 'configure',
              'options': {'network': 'bad\nname'}}, 'invalid_options'),
            ({'service': 'usteer', 'action': 'configure',
              'options': {'network': 'Home', 'confirm_coordination': 1}}, 'invalid_options'),
            ({'service': 'usteer', 'action': 'configure',
              'options': {'command': 'reboot'}}, 'invalid_options'),
            ({'service': 'usteer', 'action': 'configure',
              'options': {'network': 'Home', 'confirm_coordination': True,
                          'settings': {'command': 'reboot'}}}, 'invalid_options'),
            ({'service': 'usteer', 'action': 'configure',
              'options': {'network': 'Home', 'confirm_coordination': True,
                          'settings': {'roam_kick_delay': 'abc'}}}, 'invalid_options'),
            ({'service': 'usteer', 'action': 'install', 'options': ['x']}, 'invalid_options'),
            ({'service': 'usteer', 'action': 'configure', 'choice': 'bogus'}, 'invalid_choice'),
            ({'service': 'usteer', 'action': 'configure',
              'options': {'network': 'Home', 'confirm_coordination': True,
                          'settings': {'roam_kick_delay': '5'}}}, 'invalid_options'),
            ({'service': 'usteer', 'action': 'configure',
              'options': {'network': 'Home', 'confirm_coordination': True,
                          'settings': {'local_mode': '2'}}}, 'invalid_options'),
            ({'service': 'usteer', 'action': 'configure',
              'options': {'network': 'Home', 'confirm_coordination': True,
                          'settings': {'band_steering_interval': '3000'}}}, 'invalid_options'),
            ({'service': 'usteer', 'action': 'remove',
              'options': {'purge': 'yes'}}, 'invalid_options'),
            ({'service': 'adguard', 'action': 'purge',
              'options': {'confirm_purge': True, 'fallback': 'yes'}}, 'invalid_options'),
        ]
        for args, error in cases:
            with self.subTest(args=args):
                res = self.call('service_review', **args)
                self.assertFalse(res['ok'], res)
                self.assertEqual(res['error'], error, res)
                self.assertTrue(res['blockers'])

        fresh = self.call('service_review', service='adguard', action='install',
                          choice=None, options={})
        self.assertTrue(fresh['ok'], fresh)
        self.assertEqual(fresh['service'], 'adguard')
        self.assertEqual(fresh['action'], 'install')
        self.assertTrue(fresh['can_apply'])
        self.assertTrue(fresh['requires_confirm'])
        fresh_new = self.call('service_review', service='adguard', action='install',
                              choice='new', options={})
        self.assertTrue(fresh_new['ok'], fresh_new)
        self.assertTrue(fresh_new['can_apply'])
        for service, action, choice in (('adguard', 'reinstall', 'reinstall'),
                                        ('usteer', 'reinstall', 'reinstall')):
            reinstall = self.call('service_review', service=service, action=action,
                                  choice=choice, options={})
            self.assertNotIn(reinstall.get('error'), ('invalid_action', 'invalid_choice'), reinstall)

        self.fx.adguard_config.write_text(ADGUARD_CONFIG)
        self.fx.adguard_bin.write_text('#!/bin/sh\n')
        self.fx.adguard_bin.chmod(0o755)
        blocked = self.call('service_review', service='adguard', action='install',
                            choice=None, options={})
        self.assertFalse(blocked['ok'])
        self.assertFalse(blocked['can_apply'])
        self.assertIn('Import and manage', blocked['reason'])

        self.fx.usteer_config.write_text(
            "config usteer 'usteer'\n\toption enabled '0'\n\toption network 'lan'\n")
        imp = self.call('service_review', service='usteer', action='import',
                        choice='import', options={})
        self.assertTrue(imp['ok'], imp)
        self.assertEqual(imp['service'], 'usteer')
        self.assertTrue(imp['can_apply'])

        ext_remove = self.call('service_review', service='usteer', action='remove',
                               choice=None, options={})
        self.assertFalse(ext_remove['ok'])
        self.assertIn('not managed', ext_remove['reason'])

        purge = self.call('service_review', service='adguard', action='purge',
                          choice=None, options={'confirm_purge': True})
        self.assertFalse(purge['ok'])

        valid_opts = self.call('service_review', service='usteer', action='configure',
            choice='configure', options={'network': 'Home', 'confirm_coordination': True,
                'neighbors': False, 'transitions': True,
                'settings': {'roam_scan_snr': '-60', 'roam_kick_delay': '3000',
                             'local_mode': '0'}})
        self.assertIsNone(valid_opts.get('error'))
        self.assertFalse(valid_opts['ok'])
        self.assertFalse(valid_opts['can_apply'])
        self.assertIn('Import and manage', valid_opts['reason'])

    def test_service_apply_confirm_permission_and_blocked_preflight(self):
        for confirm in (False, None):
            args = {'service': 'adguard', 'action': 'install', 'choice': None,
                    'options': {}}
            if confirm is not None:
                args['confirm'] = confirm
            res = self.call('service_apply', **args)
            self.assertFalse(res['ok'], res)
            self.assertEqual(res['error'], 'confirmation_required')
            self.assertFalse(res.get('accepted'))
        self.assertFalse(self.fx.lock_dir.exists())
        self.assertFalse(self.fx.jobs_dir.exists() and any(self.fx.jobs_dir.iterdir()))

        self.fx.lock_parent.chmod(0o500)
        try:
            denied = self.call('service_apply', service='adguard', action='install',
                               choice=None, options={}, confirm=True)
        finally:
            self.fx.lock_parent.chmod(0o755)
        self.assertFalse(denied['ok'], denied)
        self.assertEqual(denied['error'], 'permission')
        self.assertFalse(self.fx.lock_dir.exists())

        self.fx.adguard_config.write_text(ADGUARD_CONFIG)
        blocked = self.call('service_apply', service='adguard', action='install',
                            choice=None, options={}, confirm=True)
        self.assertFalse(blocked['ok'], blocked)
        self.assertEqual(blocked['error'], 'blocked')
        self.assertIn('Import and manage', blocked['reason'])
        self.assertTrue(blocked['blockers'])
        self.assertFalse(blocked.get('accepted'))
        self.assertFalse(self.fx.lock_dir.exists())

        invalid = self.call('service_apply', service='adguard', action='install',
                            choice=None, options={'path': '/tmp/x'}, confirm=True)
        self.assertFalse(invalid['ok'])
        self.assertEqual(invalid['error'], 'invalid_options')

    def test_service_apply_job_success_polling_state_and_replay(self):
        self.fx.usteer_config.write_text(
            "config usteer 'usteer'\n\toption enabled '0'\n\toption network 'lan'\n")
        started = self.call('service_apply', service='usteer', action='import',
                            choice='import', options={}, confirm=True)
        self.assertTrue(started['ok'], started)
        self.assertTrue(started['accepted'])
        job = started['job']
        self.assertEqual(job['kind'], 'service')
        self.assertEqual(job['service'], 'usteer')
        self.assertEqual(job['action'], 'import')
        self.assertFalse(job['done'])
        self.assertNotIn('options', job)
        job_id = job['id']

        done = self.wait_job(job_id, method='usteer_job_status')
        self.assertTrue(done['done'], done)
        self.assertTrue(done['ok'], done)
        self.assertEqual(done['service'], 'usteer')
        self.assertEqual(done['action'], 'import')
        self.assertFalse(done['partial'])
        self.assertEqual(done['result']['ownership'], {'mode': 'managed', 'origin': 'import'})
        self.assertEqual(done['result']['result']['origin'], 'import')
        self.assertTrue(done['result']['result']['snapshot'])
        self.assertEqual(done['result']['service'], 'usteer')
        self.assertTrue(done['steps'])
        self.assertTrue(all(s['status'] == 'ok' for s in done['steps']), done['steps'])
        self.assertFalse(self.fx.lock_dir.exists())

        state = self.call('service_state', service='usteer')
        self.assertTrue(state['ok'], state)
        self.assertEqual(state['ownership'], {'mode': 'managed', 'origin': 'import'})
        self.assertEqual(state['job']['id'], job_id)
        self.assertTrue(state['job']['done'])
        self.assertTrue(state['job']['ok'])
        self.assertIsNotNone(state['transaction'])
        self.assertIn('snapshot', state['transaction'])

        # Replaying a completed service job does nothing.
        before = (self.fx.etc / 'easywrt/service-ownership.json').read_bytes()
        script = self.fx.tmp / 'addons.uc'
        replay = subprocess.run(
            [str(self.exe), '-L', str(self.exe.parent / '*.so'),
             '-L', str(self.fx.mod / '*.uc'), str(script), '__run_job', job_id],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=5)
        self.assertEqual(replay.returncode, 0, replay.stderr)
        self.assertEqual((self.fx.etc / 'easywrt/service-ownership.json').read_bytes(), before)
        self.assertFalse(self.fx.lock_dir.exists())

    def test_service_apply_partial_failure_and_purge_confirmation(self):
        self.fx.write_stub_adguard()
        started = self.call('service_apply', service='adguard', action='install',
                            choice=None, options={}, confirm=True)
        self.assertTrue(started['accepted'], started)
        done = self.wait_job(started['job']['id'], method='adguard_job_status')
        self.assertTrue(done['done'])
        self.assertFalse(done['ok'])
        self.assertEqual(done['error'], 'dns_enable')
        self.assertIn('DNS changes failed', done['reason'])
        self.assertTrue(done['partial'])
        self.assertTrue(done['result']['partial'])
        self.assertEqual(done['result']['ownership'], {'mode': 'managed', 'origin': 'new'})
        self.assertEqual([s['status'] for s in done['steps']], ['ok', 'failed'])
        self.assertFalse(self.fx.lock_dir.exists())

        purged = self.call('service_apply', service='adguard', action='purge',
                           choice=None, options={'confirm_purge': True}, confirm=True)
        self.assertTrue(purged['accepted'], purged)
        purge_done = self.wait_job(purged['job']['id'], method='adguard_job_status')
        self.assertTrue(purge_done['ok'], purge_done)
        self.assertTrue(purge_done['result']['result']['purged'])
        self.assertEqual([s['status'] for s in purge_done['steps']], ['ok'])
        self.assertFalse(self.fx.lock_dir.exists())

        unconfirmed = self.call('service_apply', service='adguard', action='purge',
                                choice=None, options={}, confirm=True)
        self.assertTrue(unconfirmed['accepted'], unconfirmed)
        unconfirmed_done = self.wait_job(unconfirmed['job']['id'], method='adguard_job_status')
        self.assertFalse(unconfirmed_done['ok'])
        self.assertEqual(unconfirmed_done['error'], 'purge_confirmation_required')
        self.assertFalse(unconfirmed_done['partial'])
        self.assertFalse(self.fx.lock_dir.exists())

    def setup_usteer_service(self):
        self.fx.usteer_config.write_text(
            "config usteer 'usteer'\n\toption enabled '0'\n\toption network 'lan'\n")
        self.fx.usteer_init.write_text('#!/bin/sh\nexit 0\n')
        self.fx.usteer_init.chmod(0o755)
        wifi = self.fx.tmp / 'sbin/wifi'
        wifi.parent.mkdir(parents=True, exist_ok=True)
        wifi.write_text('#!/bin/sh\nexit 0\n')
        wifi.chmod(0o755)
        (self.fx.config / 'wireless').write_text(
            "config wifi-device 'radio0'\n\toption band '2g'\n"
            "config wifi-iface 'default_radio0'\n\toption device 'radio0'\n"
            "\toption mode 'ap'\n\toption ssid 'Home'\n\toption network 'lan'\n"
            "\toption ieee80211r '1'\n")

    def setup_adguard_connect(self):
        self.fx.adguard_config.write_text(ADGUARD_CONFIG)
        self.fx.adguard_bin.write_text('#!/bin/sh\n')
        self.fx.adguard_bin.chmod(0o755)
        self.fx.adguard_access.parent.mkdir(parents=True, exist_ok=True)
        self.fx.adguard_access.parent.chmod(0o700)
        self.fx.adguard_access.write_text(json.dumps({
            'user': 'easywrt_0123456789abcdef0123456789abcdef',
            'password': 'test-only-password', 'managed': True,
            'host': '127.0.0.1', 'port': 3081}))
        self.fx.adguard_access.chmod(0o600)

    def test_scoped_methods_force_service_and_reach_lifecycle(self):
        state = self.call('adguard_service_state', service='usteer')
        self.assertTrue(state['ok'], state)
        self.assertEqual(state['service'], 'adguard')
        review = self.call('adguard_service_review', service='usteer',
                           action='install', choice='new', options={})
        self.assertTrue(review['ok'], review)
        self.assertEqual(review['service'], 'adguard')
        self.assertEqual(review['action'], 'install')
        self.assertTrue(review['can_apply'])

        self.setup_usteer_service()
        before = self.call('adguard_service_state')['ownership']
        pre = self.call('usteer_service_review', service='adguard',
                        action='configure', choice='configure',
                        options={'network': 'Home', 'confirm_coordination': True})
        self.assertEqual(pre['service'], 'usteer')
        self.assertFalse(pre['ok'])
        self.assertIn('Import and manage', pre['reason'])

        started = self.call('usteer_service_apply', service='adguard',
                            action='import', choice='import', options={}, confirm=True)
        self.assertTrue(started['accepted'], started)
        self.assertEqual(started['job']['service'], 'usteer')
        done = self.wait_job(started['job']['id'], method='usteer_job_status')
        self.assertTrue(done['ok'], done)
        self.assertEqual(done['service'], 'usteer')
        self.assertEqual(done['result']['ownership'], {'mode': 'managed', 'origin': 'import'})

        options = {'network': 'Home', 'confirm_coordination': True,
                   'neighbors': False, 'transitions': True,
                   'settings': {'roam_scan_snr': '-60', 'roam_kick_delay': '3000',
                                'local_mode': '0'}}
        configure_review = self.call('usteer_service_review', service='adguard',
                                     action='configure', choice='configure', options=options)
        self.assertTrue(configure_review['ok'], configure_review)
        self.assertTrue(configure_review['can_apply'])
        configured = self.call('usteer_service_apply', service='adguard',
                               action='configure', choice='configure', options=options, confirm=True)
        self.assertTrue(configured['accepted'], configured)
        self.assertEqual(configured['job']['service'], 'usteer')
        result = self.wait_job(configured['job']['id'], method='usteer_job_status')
        self.assertTrue(result['ok'], result)
        self.assertTrue(result['result']['result']['configured'])
        self.assertEqual(result['result']['result']['network'], 'Home')
        cfg = self.fx.usteer_config.read_text()
        for line in ("option roam_scan_snr '-60'", "option roam_kick_delay '3000'",
                     "option local_mode '0'", "option enabled '1'", "option network 'lan'"):
            self.assertIn(line, cfg)
        wireless = (self.fx.config / 'wireless').read_text()
        self.assertIn("option ieee80211k '0'", wireless)
        self.assertIn("option bss_transition '1'", wireless)
        self.assertIn("option ieee80211r '1'", wireless)
        self.assertEqual(self.call('adguard_service_state')['ownership'], before)

        self.setup_adguard_connect()
        ad_started = self.call('adguard_service_apply', service='usteer',
                               action='connect', choice='connect', options={}, confirm=True)
        self.assertTrue(ad_started['accepted'], ad_started)
        self.assertEqual(ad_started['job']['service'], 'adguard')
        ad_done = self.wait_job(ad_started['job']['id'], method='adguard_job_status')
        self.assertTrue(ad_done['ok'], ad_done)
        self.assertEqual(ad_done['service'], 'adguard')
        self.assertEqual(ad_done['result']['ownership'], {'mode': 'connected', 'origin': 'existing'})

    def test_scoped_job_status_rejects_other_service_and_invalid_ids(self):
        self.setup_usteer_service()
        u_job = self.call('usteer_service_apply', action='import', choice='import',
                          options={}, confirm=True)
        self.assertTrue(u_job['accepted'], u_job)
        u_id = u_job['job']['id']
        denied = self.call('adguard_job_status', id=u_id)
        self.assertTrue(denied['done'])
        self.assertFalse(denied['ok'])
        self.assertEqual(denied['error'], 'not_found')
        self.assertIn('AdGuard Home', denied['reason'])
        self.assertIsNone(denied.get('result'))
        self.assertIsNone(denied.get('service'))
        self.assertEqual(self.call('adguard_job_status', id='bad id')['error'], 'invalid_id')
        self.assertTrue(self.wait_job(u_id, method='usteer_job_status')['ok'])

        self.setup_adguard_connect()
        a_job = self.call('adguard_service_apply', action='connect', choice='connect',
                          options={}, confirm=True)
        self.assertTrue(a_job['accepted'], a_job)
        a_id = a_job['job']['id']
        denied_u = self.call('usteer_job_status', id=a_id)
        self.assertTrue(denied_u['done'])
        self.assertFalse(denied_u['ok'])
        self.assertEqual(denied_u['error'], 'not_found')
        self.assertIn('uSteer', denied_u['reason'])
        self.assertIsNone(denied_u.get('result'))
        self.assertEqual(self.call('usteer_job_status', id='../escape')['error'], 'invalid_id')

        self.assertTrue(self.wait_job(a_id, method='adguard_job_status')['ok'])
        self.assertTrue(self.wait_job(u_id, method='usteer_job_status')['ok'])
        self.assertTrue(self.wait_job(a_id, method='adguard_job_status')['ok'])


    def _write_job_record(self, job):
        self.fx.jobs_dir.mkdir(parents=True, exist_ok=True)
        self.fx.jobs_dir.chmod(0o700)
        path = self.fx.jobs_dir / (job['id'] + '.json')
        path.write_text(json.dumps(job))
        path.chmod(0o600)

    def test_addon_jobs_and_service_jobs_are_isolated(self):
        base = {
            'schema': 1, 't0': int(time.time()), 't1': int(time.time()),
            'done': True, 'ok': True, 'error': None, 'reason': None,
            'blockers': [], 'warnings': [], 'steps': [], 'result': None, 'pid': None
        }
        addon_job = dict(base, id='a-addon-adguard', kind='apply', operation='install',
                         service='adguard', action='install', ids=['adguard'])
        service_job = dict(base, id='a-service-adguard', kind='service', operation='connect',
                           service='adguard', action='connect', choice='connect')
        self._write_job_record(addon_job)
        self._write_job_record(service_job)

        # Generic add-on polling never exposes lifecycle jobs.
        generic_service = self.call('job_status', id=service_job['id'])
        self.assertEqual(generic_service['error'], 'not_found')
        self.assertTrue(generic_service['done'])
        self.assertTrue(self.call('job_status', id=addon_job['id'])['ok'])
        # Scoped polling never exposes package jobs, even with the same service id.
        scoped_addon = self.call('adguard_job_status', id=addon_job['id'])
        self.assertEqual(scoped_addon['error'], 'not_found')
        self.assertTrue(scoped_addon['done'])
        self.assertTrue(self.call('adguard_job_status', id=service_job['id'])['ok'])
        denied_u = self.call('usteer_job_status', id=service_job['id'])
        self.assertEqual(denied_u['error'], 'not_found')

        # service_state reports only actual lifecycle jobs.
        self.fx.usteer_config.write_text(
            "config usteer 'usteer'\n\toption enabled '0'\n\toption network 'lan'\n")
        newer_addon = dict(addon_job, id='a-addon-newer', t0=int(time.time()) + 10)
        self._write_job_record(newer_addon)
        state = self.call('service_state', service='adguard')
        self.assertTrue(state['ok'], state)
        self.assertEqual(state['job']['id'], service_job['id'])
        self.assertEqual(state['job']['kind'], 'service')

    def test_legacy_unpair_stale_connected_state_is_reported_external(self):
        self.setup_adguard_connect()
        started = self.call('adguard_service_apply', action='connect', choice='connect',
                            options={}, confirm=True)
        self.assertTrue(started['accepted'], started)
        done = self.wait_job(started['job']['id'], method='adguard_job_status')
        self.assertTrue(done['ok'], done)
        self.assertEqual(self.call('adguard_service_state')['ownership']['mode'], 'connected')
        self.fx.adguard_access.unlink()
        state = self.call('adguard_service_state')
        self.assertTrue(state['ok'], state)
        self.assertEqual(state['ownership']['mode'], 'external')

    def test_service_state_review_and_jobs_never_expose_secrets(self):
        self.fx.adguard_config.write_text(ADGUARD_CONFIG)
        self.fx.adguard_bin.write_text('#!/bin/sh\n')
        self.fx.adguard_bin.chmod(0o755)
        self.fx.adguard_access.parent.mkdir(parents=True, exist_ok=True)
        self.fx.adguard_access.parent.chmod(0o700)
        secret = 'SuperSecretPassword123'
        self.fx.adguard_access.write_text(json.dumps({
            'user': 'easywrt_0123456789abcdef0123456789abcdef',
            'password': secret, 'managed': True, 'host': '127.0.0.1', 'port': 3081}))
        self.fx.adguard_access.chmod(0o600)
        config_hash = '$2a$10$' + 'A' * 53

        state = self.call('service_state', service='adguard')
        self.assertTrue(state['ok'], state)
        review = self.call('service_review', service='adguard', action='connect',
                           choice='connect', options={})
        self.assertTrue(review['ok'], review)
        for payload in (state, review):
            text = json.dumps(payload)
            self.assertNotIn(secret, text)
            self.assertNotIn(config_hash, text)
            self.assertNotIn('"password"', text)

        rejected = self.call('service_apply', service='adguard', action='connect',
                             choice='connect', options={'password': secret}, confirm=True)
        self.assertFalse(rejected['ok'])
        self.assertEqual(rejected['error'], 'invalid_options')
        self.assertNotIn(secret, json.dumps(rejected))

        started = self.call('service_apply', service='adguard', action='connect',
                            choice='connect', options={}, confirm=True)
        self.assertTrue(started['accepted'], started)
        done = self.wait_job(started['job']['id'], method='adguard_job_status')
        self.assertTrue(done['ok'], done)
        for payload in (started, done, self.call('service_state', service='adguard')):
            text = json.dumps(payload)
            self.assertNotIn(secret, text)
            self.assertNotIn(config_hash, text)
            self.assertNotIn('"password"', text)
        record = (self.fx.jobs_dir / (started['job']['id'] + '.json')).read_text()
        self.assertNotIn(secret, record)
        self.assertNotIn('"password"', record)


if __name__ == '__main__':
    unittest.main()
