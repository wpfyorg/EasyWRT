"""Host tests for optional Automatic speed (cake-autorate) backend."""
import tempfile
import json
import unittest

from tests.test_sqm_rpc import BIN, OVERLAY, Fixture

AR = OVERLAY / 'usr/share/ucode/cortex/sqm_autorate.uc'
SCAN = OVERLAY / 'usr/share/ucode/cortex/autorate_scan.uc'
RPCD = OVERLAY / 'usr/share/rpcd/ucode/easywrt-autorate.uc'
ACL = OVERLAY / 'usr/share/rpcd/acl.d/easywrt-autorate.json'
INIT = OVERLAY / 'etc/init.d/easywrt-cake-autorate'
SUPERVISOR = OVERLAY / 'usr/libexec/easywrt-cake-autorate'
VENDOR = OVERLAY / 'usr/lib/easywrt-cake-autorate'


def opts(wan='wan', dl=('25', '90', '120'), ul=('5', '18', '30')):
    return {
        'wan': wan,
        'download_min': dl[0], 'download_base': dl[1], 'download_max': dl[2],
        'upload_min': ul[0], 'upload_base': ul[1], 'upload_max': ul[2],
    }


@unittest.skipUnless(BIN, 'requires local ucode with fs.so')
class SqmAutorateTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.fx = Fixture(tmp.name)
        self.fx.write_our_init()
        self.fx.install_packages()
        self.fx.make_owned_sqm()

    def review(self, action, options):
        return self.fx.run_autorate('review', action, options)

    def apply(self, action, options):
        r = self.review(action, options)
        self.assertTrue(r.get('can_apply'), r)
        a = self.fx.run_autorate('apply', action, dict(options, base=r['base'], confirm=True))
        self.assertTrue(a.get('ok'), a)
        return a

    def enable(self, options=None):
        return self.apply('enable', options or opts())

    def test_acl_rpcd_vendor_and_init_contract(self):
        acl = json.loads(ACL.read_text())['easywrt-autorate']
        self.assertEqual(acl['read']['ubus']['easywrt.autorate'], ['status'])
        self.assertEqual(acl['write']['ubus']['easywrt.autorate'],
                         ['review', 'apply', 'disable', 'recover'])
        src = RPCD.read_text()
        for fn in ('status', 'review', 'apply', 'disable', 'recover'):
            self.assertIn(fn, src)
        self.assertIn('GNU General Public License', (VENDOR / 'LICENCE.md').read_text())
        self.assertTrue((VENDOR / 'cake-autorate.sh').is_file())
        self.assertIn('GPL-2.0', (VENDOR / 'README.easywrt.md').read_text())
        init = INIT.read_text()
        self.assertIn('START=97', init)
        self.assertIn('USE_PROCD=1', init)
        self.assertIn('PROG=/usr/libexec/easywrt-cake-autorate', init)
        self.assertIn('procd_set_param respawn', init)
        self.assertIn('log_to_file=0', AR.read_text())
        self.assertNotIn('logger ', SUPERVISOR.read_text())

    def test_status_lists_packages_suggested_reflectors_and_no_wan(self):
        st = self.fx.run_autorate('status')
        self.assertTrue(st['ok'])
        self.assertEqual(st['packages']['missing'], [])
        self.assertEqual(st['packages']['required'],
                         ['bash', 'fping', 'sqm-scripts', 'kmod-sched-cake'])
        self.assertNotIn('presets', st)
        self.assertTrue(st['reflectors']['hosts'])
        self.assertGreater(len(st['reflectors']['hosts']), 5)
        self.assertEqual(st['reflectors']['interval_s'], 0.3)
        wan = [w for w in st['wans'] if w['wan'] == 'wan'][0]
        self.assertEqual(wan['state'], 'off')
        self.assertTrue(wan['managed'])
        self.assertIsNone(wan['last_error'])
        self.assertEqual(wan['suggested'], {
            'download': { 'highest': '90', 'normal': '72', 'lowest': '27' },
            'upload': { 'highest': '18', 'normal': '14.4', 'lowest': '5.4' }
        })
        # no WAN configured at all
        self.fx.network_config.write_text('')
        r = self.review('enable', opts())
        self.assertFalse(r['can_apply'])
        self.assertTrue(any('existing Internet connection' in b for b in r['blockers']))

    def test_missing_packages_block_enable(self):
        self.fx.install_packages(skip=('fping',))
        st = self.fx.run_autorate('status')
        self.assertEqual(st['packages']['missing'], ['fping'])
        r = self.review('enable', opts())
        self.assertFalse(r['can_apply'])
        self.assertTrue(any('fping' in b for b in r['blockers']))
        self.fx.install_packages(skip=('kmod-sched-cake',))
        r = self.review('enable', opts())
        self.assertTrue(any('kmod-sched-cake' in b for b in r['blockers']))

    def test_requires_owned_cake_sqm(self):
        self.fx.sqm_config.unlink()
        r = self.review('enable', opts())
        self.assertFalse(r['can_apply'])
        self.assertTrue(any('Smart Queues' in b for b in r['blockers']), r)
        # external queue is refused on a fresh install without EasyWRT ownership
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        fx = Fixture(tmp.name)
        fx.write_our_init()
        fx.install_packages()
        fx.sqm_config.write_text(
            "config queue 'wanq'\n\toption interface 'eth0'\n\toption enabled '1'\n"
            "\toption download '90000'\n\toption upload '18000'\n\toption qdisc 'cake'\n")
        r = fx.run_autorate('review', 'enable', opts())
        self.assertFalse(r['can_apply'])
        self.assertTrue(any('Smart Queues' in b for b in r['blockers']), r)

    def test_validation_rejects_bad_numbers_and_injection(self):
        bad_values = [
            '90; touch /tmp/ew_pwn', '$(id)', '`id`', '90\nul_if=evil',
            "90' ; reboot ; '", '-5', '0', '10001', '1e3', '90.1234',
            ' 90', '90 ', 'abc', '', None, 90, '0x10', '90/2',
        ]
        for field in ('download_min', 'download_base', 'download_max',
                      'upload_min', 'upload_base', 'upload_max'):
            for bad in bad_values:
                o = opts()
                o[field] = bad
                r = self.review('enable', o)
                self.assertFalse(r['can_apply'], (field, bad, r))
                self.assertTrue(r['blockers'], (field, bad))
        # ordering and limits
        for dl, ul in [
            (('100', '90', '120'), ('5', '18', '30')),
            (('25', '130', '120'), ('5', '18', '30')),
            (('25', '90', '120'), ('50', '18', '30')),
            (('25', '90', '120'), ('5', '40', '30')),
            (('0.5', '0.5', '0.5'), ('0.5', '0.5', '0.5')),
        ]:
            r = self.review('enable', opts(dl=dl, ul=ul))
            self.assertFalse(r['can_apply'], (dl, ul, r))
        r = self.review('enable', opts(wan='wan;id'))
        self.assertFalse(r['can_apply'])
        # nothing written or started
        self.assertFalse(self.fx.autorate_config.exists())
        self.assertFalse(self.fx.our_conf_dir.exists())
        self.assertNotIn('easywrt-cake-autorate restart', self.fx.init_log.read_text()
                         if self.fx.init_log.exists() else '')
        # injection string in a valid-looking field never reaches generated shell file
        r = self.review('enable', opts())
        self.assertTrue(r['can_apply'], r)
        a = self.fx.run_autorate('apply', 'enable', dict(
            opts(), base=r['base'], confirm=True,
            download_base='90; touch /tmp/ew_pwn'))
        self.assertFalse(a['ok'])
        self.assertFalse((self.fx.our_conf_dir / 'config.ew_wan.sh').exists())

    def test_review_apply_ownership_generated_config_and_sqm_managed(self):
        r = self.review('enable', opts(dl=('25', '90.5', '120'), ul=('5', '18', '30')))
        self.assertTrue(r['can_apply'], r)
        self.assertEqual(r['after']['download_base'], '90500')
        self.assertEqual(r['after']['upload_min'], '5000')
        self.assertFalse(self.fx.autorate_config.exists())
        a = self.fx.run_autorate('apply', 'enable', dict(
            opts(dl=('25', '90.5', '120'), ul=('5', '18', '30')),
            base=r['base'], confirm=True))
        self.assertTrue(a['ok'], a)
        cfg = self.fx.autorate_config.read_text()
        self.assertIn("option enabled '1'", cfg)
        self.assertIn("option wan 'wan'", cfg)
        self.assertIn("option download_base '90500'", cfg)
        self.assertEqual(self.fx.autorate_config.stat().st_mode & 0o777, 0o600)
        gen = self.fx.our_conf_dir / 'config.ew_wan.sh'
        self.assertTrue(gen.is_file())
        self.assertEqual(gen.stat().st_mode & 0o777, 0o600)
        text = gen.read_text()
        for line in ("dl_if='ifb4eth0'", "ul_if='eth0'",
                     'min_dl_shaper_rate_kbps=25000',
                     'base_dl_shaper_rate_kbps=90500',
                     'max_dl_shaper_rate_kbps=120000',
                     'min_ul_shaper_rate_kbps=5000',
                     'base_ul_shaper_rate_kbps=18000',
                     'max_ul_shaper_rate_kbps=30000',
                     'connection_active_thr_kbps=2000',
                     'no_pingers=6', 'reflector_ping_interval_s=0.3',
                     'pinger_binary=fping', 'log_to_file=0',
                     'log_DEBUG_messages_to_syslog=0'):
            self.assertIn(line, text)
        self.assertIn('easywrt-cake-autorate enable', self.fx.init_log.read_text())
        self.assertIn('easywrt-cake-autorate restart', self.fx.init_log.read_text())
        own = self.fx.ownership()['services']['autorate']
        self.assertEqual(own['mode'], 'managed')
        self.assertTrue(own['enabled_by_us'])
        self.assertIn('ew_wan', own['wans'])
        st = self.fx.run_autorate('status')
        self.assertTrue(st['enabled'])
        self.assertTrue(st['running'])
        self.assertTrue(st['service_enabled'])
        self.assertIsNone(st['problem'])
        wan = [w for w in st['wans'] if w['wan'] == 'wan'][0]
        self.assertEqual(wan['state'], 'running')
        self.assertEqual(wan['interface'], 'eth0')
        self.assertEqual(wan['rates']['download_kbps'], 90000)
        self.assertEqual(wan['rates']['upload_kbps'], 18000)
        self.assertEqual(wan['options']['download']['base'], '90.5')
        self.assertTrue(st['recoverable'])
        # sqm.uc recognises our managed autorate as ours, not external
        sq = self.fx.run('status')
        self.assertTrue(sq['configured']['owned'])
        q = sq['configured']['queues'][0]
        self.assertFalse(q['drifted'])
        self.assertTrue(q['autorate']['managed'])
        self.assertEqual(q['autorate']['instance'], 'ew_wan')
        # sqm changes are blocked with one clear path
        sr = self.fx.run('review', 'update', {'wan': 'wan', 'download': '80', 'upload': '16'})
        self.assertFalse(sr['can_apply'])
        self.assertTrue(any('Automatic speed is on' in b for b in sr['blockers']), sr)
        sd = self.fx.run('review', 'disable', {'wan': 'wan'})
        self.assertTrue(sd['can_apply'], sd)
        self.assertFalse(any('Automatic speed is on' in b for b in sd['blockers']), sd)
        # update keeps one section and changes generated config
        self.apply('update', opts(dl=('20', '80', '100'), ul=('4', '15', '25')))
        gen2 = (self.fx.our_conf_dir / 'config.ew_wan.sh').read_text()
        self.assertIn('base_dl_shaper_rate_kbps=80000', gen2)
        self.assertIn('max_ul_shaper_rate_kbps=25000', gen2)
        self.assertEqual(self.fx.autorate_config.read_text().count("config autorate 'ew_wan'"), 1)
        self.assertEqual(self.fx.autorate_config.read_text().count('config autorate'), 1)
        # second WAN on a different interface
        self.fx.make_owned_sqm(wan='wan2', download='50000', upload='10000')
        self.enable(opts(wan='wan2', dl=('10', '40', '60'), ul=('2', '8', '15')))
        st = self.fx.run_autorate('status')
        self.assertEqual(len([w for w in st['wans'] if w['state'] == 'running']), 2)
        self.assertTrue((self.fx.our_conf_dir / 'config.ew_wan2.sh').is_file())
        self.assertIn("ul_if='pppoe-wan2'",
                      (self.fx.our_conf_dir / 'config.ew_wan2.sh').read_text())

    def test_turn_off_restores_fixed_and_allows_sqm(self):
        self.enable()
        # simulate autorate having lowered shaping to minimum
        (self.fx.root / 'tc-state').write_text('on eth0 ifb4eth0')
        r = self.review('disable', {'wan': 'wan'})
        self.assertTrue(r['can_apply'], r)
        a = self.fx.run_autorate('disable', dict({'wan': 'wan'}, base=r['base'], confirm=True))
        self.assertTrue(a['ok'], a)
        self.assertFalse((self.fx.our_conf_dir / 'config.ew_wan.sh').exists())
        cfg = self.fx.autorate_config.read_text()
        self.assertIn("option enabled '0'", cfg)
        self.assertIn('easywrt-cake-autorate stop', self.fx.init_log.read_text())
        self.assertIn('easywrt-cake-autorate disable', self.fx.init_log.read_text())
        # sqm restart ran, restoring fixed rates
        self.assertIn('restart', self.fx.init_log.read_text())
        self.assertEqual((self.fx.root / 'tc-state').read_text(), 'on eth0 ifb4eth0')
        st = self.fx.run_autorate('status')
        self.assertFalse(st['enabled'])
        self.assertFalse(st['running'])
        self.assertFalse(st['service_enabled'])
        wan = [w for w in st['wans'] if w['wan'] == 'wan'][0]
        self.assertEqual(wan['state'], 'off')
        self.assertEqual(wan['rates']['download_kbps'], 90000)
        # sqm can now be changed and turned off again
        sr = self.fx.run('review', 'update', {'wan': 'wan', 'download': '80', 'upload': '16'})
        self.assertTrue(sr['can_apply'], sr)

    def test_sqm_disable_turns_off_managed_autorate(self):
        self.enable()
        sr = self.fx.run('review', 'disable', {'wan': 'wan'})
        self.assertTrue(sr['can_apply'], sr)
        a = self.fx.run('disable', {'wan': 'wan', 'base': sr['base'], 'confirm': True})
        self.assertTrue(a['ok'], a)
        self.assertFalse((self.fx.our_conf_dir / 'config.ew_wan.sh').exists())
        st = self.fx.run_autorate('status')
        self.assertFalse(st['enabled'])
        self.assertFalse(st['running'])
        cfg = self.fx.autorate_config.read_text()
        self.assertIn("option enabled '0'", cfg)

    def test_enable_requires_both_sqm_directions_shaped(self):
        for dl, ul in (('0', '18'), ('90', '0')):
            r = self.fx.run('review', 'update', {'wan': 'wan', 'download': dl, 'upload': ul})
            self.assertTrue(r['can_apply'], r)
            a = self.fx.run('apply', 'update', {'wan': 'wan', 'download': dl, 'upload': ul,
                                                'base': r['base'], 'confirm': True})
            self.assertTrue(a['ok'], a)
            r = self.review('enable', opts())
            self.assertFalse(r['can_apply'], r)
            self.assertTrue(any('download and upload' in b for b in r['blockers']), r)

    def test_restore_restarts_sqm_before_automatic_speed_workers(self):
        import sys
        self.enable()
        self.fx.our_init.write_text(
            f"#!{sys.executable}\nimport sys\nfrom pathlib import Path\n"
            f"running = Path({str(self.fx.our_init_running)!r})\n"
            "action = sys.argv[1] if len(sys.argv) > 1 else ''\n"
            f"open({str(self.fx.init_log)!r}, 'a').write('easywrt-cake-autorate ' + action + '\\n')\n"
            "if action == 'stop':\n    running.unlink(missing_ok=True)\n"
            "elif action == 'restart':\n    running.write_text('1')\n    sys.exit(1)\n"
            "elif action == 'running':\n    sys.exit(0 if running.exists() else 1)\n"
            "sys.exit(0)\n")
        self.fx.our_init.chmod(0o755)
        self.fx.init_log.write_text('')
        r = self.review('update', opts(dl=('30', '80', '100'), ul=('6', '16', '25')))
        self.assertTrue(r['can_apply'], r)
        a = self.fx.run_autorate('apply', 'update', dict(
            opts(dl=('30', '80', '100'), ul=('6', '16', '25')), base=r['base'], confirm=True))
        self.assertFalse(a['ok'], a)
        lines = self.fx.init_log.read_text().splitlines()
        self.assertIn('restart', lines)
        self.assertLess(lines.index('restart'), lines.index('easywrt-cake-autorate restart', lines.index('restart')))

    def test_disable_reports_sqm_restart_failure(self):
        self.enable()
        text = self.fx.sqm_init.read_text()
        self.assertIn('sys.exit(0)', text)
        self.fx.sqm_init.write_text(
            text.replace('sys.exit(0)', "sys.exit(1 if action == 'restart' else 0)"))
        r = self.review('disable', {'wan': 'wan'})
        self.assertTrue(r['can_apply'], r)
        a = self.fx.run_autorate('disable', dict({'wan': 'wan'}, base=r['base'], confirm=True))
        self.assertFalse(a['ok'], a)
        self.assertEqual(a['error'], 'service')

    def test_sqm_apply_disable_turns_off_managed_autorate(self):
        self.enable()
        sr = self.fx.run('review', 'disable', {'wan': 'wan'})
        self.assertTrue(sr['can_apply'], sr)
        a = self.fx.run('apply', 'disable', {'wan': 'wan', 'base': sr['base'], 'confirm': True})
        self.assertTrue(a['ok'], a)
        self.assertFalse((self.fx.our_conf_dir / 'config.ew_wan.sh').exists())
        st = self.fx.run_autorate('status')
        self.assertFalse(st['enabled'])
        self.assertFalse(st['running'])

    def test_invalid_sqm_disable_does_not_touch_automatic_speed(self):
        self.enable()
        sr = self.fx.run('review', 'disable', {'wan': 'wan'})
        self.assertTrue(sr['can_apply'], sr)
        for options in ({'wan': 'wan', 'confirm': True},
                        {'wan': 'wan', 'confirm': True, 'base': 'stale'}):
            a = self.fx.run('apply', 'disable', options)
            self.assertFalse(a['ok'], a)
            st = self.fx.run_autorate('status')
            self.assertTrue(st['enabled'], a)
            self.assertTrue(st['running'], a)
            self.assertTrue((self.fx.our_conf_dir / 'config.ew_wan.sh').exists())

    def test_failed_sqm_disable_restores_automatic_speed(self):
        import sys
        self.enable()
        count = self.fx.root / 'sqm-restarts'
        self.fx.sqm_init.write_text(
            f"#!{sys.executable}\nimport sys\nfrom pathlib import Path\n"
            f"n = int(Path({str(count)!r}).read_text()) + 1 if Path({str(count)!r}).exists() else 1\n"
            f"Path({str(count)!r}).write_text(str(n))\n"
            "if len(sys.argv) > 1 and sys.argv[1] == 'restart' and n == 2:\n    sys.exit(1)\n"
            "sys.exit(0)\n")
        self.fx.sqm_init.chmod(0o755)
        sr = self.fx.run('review', 'disable', {'wan': 'wan'})
        self.assertTrue(sr['can_apply'], sr)
        a = self.fx.run('disable', {'wan': 'wan', 'base': sr['base'], 'confirm': True})
        self.assertFalse(a['ok'], a)
        st = self.fx.run_autorate('status')
        self.assertTrue(st['enabled'], a)
        self.assertTrue(st['running'], a)
        self.assertTrue((self.fx.our_conf_dir / 'config.ew_wan.sh').exists())
        self.assertIn("option enabled '1'", self.fx.autorate_config.read_text())

    def test_external_running_other_interface_blocks_enable_disable_and_recover(self):
        self.fx.write_autorate_init(running=True, enabled=True)
        self.fx.write_autorate_config(
            instance='primary',
            content="dl_if='ifb4eth1'\nul_if='eth1'\n"
                    "min_dl_shaper_rate_kbps=10000\nbase_dl_shaper_rate_kbps=50000\n"
                    "max_dl_shaper_rate_kbps=100000\nmin_ul_shaper_rate_kbps=2000\n"
                    "base_ul_shaper_rate_kbps=10000\nmax_ul_shaper_rate_kbps=20000\n")
        self.fx.make_autorate_run_dir('primary')
        r = self.review('enable', opts())
        self.assertFalse(r['can_apply'], r)
        self.assertTrue(any('cake-autorate is already running' in b for b in r['blockers']), r)
        self.assertFalse(self.fx.our_conf_dir.exists())
        self.fx.autorate_init.unlink()
        self.fx.autorate_root_dir.joinpath('config.primary.sh').unlink()
        self.enable()
        self.fx.write_autorate_init(running=True, enabled=True)
        self.fx.write_autorate_config(
            instance='primary',
            content="dl_if='ifb4eth1'\nul_if='eth1'\n")
        self.fx.make_autorate_run_dir('primary')
        d = self.review('disable', {'wan': 'wan'})
        self.assertFalse(d['can_apply'], d)
        self.assertTrue(any('cake-autorate is already running' in b for b in d['blockers']), d)
        rec = self.fx.run_autorate('recover', {'confirm': True})
        self.assertFalse(rec['ok'], rec)
        self.assertEqual(rec['error'], 'conflict')
        st = self.fx.run_autorate('status')
        self.assertTrue(st['enabled'], rec)

    def test_turn_off_when_crashed_and_status_not_running(self):
        self.enable()
        self.fx.our_init_running.unlink()
        st = self.fx.run_autorate('status')
        self.assertTrue(st['enabled'])
        self.assertFalse(st['running'])
        self.assertEqual(st['problem'], 'not_running')
        wan = [w for w in st['wans'] if w['wan'] == 'wan'][0]
        self.assertEqual(wan['state'], 'stopped')
        # disabling works even though service is not running
        r = self.review('disable', {'wan': 'wan'})
        self.assertTrue(r['can_apply'], r)
        a = self.fx.run_autorate('disable', dict({'wan': 'wan'}, base=r['base'], confirm=True))
        self.assertTrue(a['ok'], a)
        self.assertFalse((self.fx.our_conf_dir / 'config.ew_wan.sh').exists())
        # applying while stopped restarts the service
        self.enable()
        self.assertTrue(self.fx.our_init_running.exists())

    def test_recover_restores_previous_config_ownership_and_service(self):
        self.enable()
        rec0 = self.fx.run_autorate('recover', {'confirm': True})
        self.assertTrue(rec0['ok'], rec0)
        self.assertFalse(self.fx.autorate_config.exists())
        self.assertFalse((self.fx.our_conf_dir / 'config.ew_wan.sh').exists())
        st0 = self.fx.run_autorate('status')
        self.assertFalse(st0['enabled'])
        self.assertFalse(st0['running'])
        self.assertIn('easywrt-cake-autorate stop', self.fx.init_log.read_text())
        # update then recover restores the enabled settings
        self.enable()
        self.apply('update', opts(dl=('20', '80', '100'), ul=('4', '15', '25')))
        st = self.fx.run_autorate('status')
        self.assertTrue(st['recoverable'])
        rec = self.fx.run_autorate('recover', {'confirm': True})
        self.assertTrue(rec['ok'], rec)
        self.assertIn("option download_base '90000'", self.fx.autorate_config.read_text())
        gen = (self.fx.our_conf_dir / 'config.ew_wan.sh').read_text()
        self.assertIn('base_dl_shaper_rate_kbps=90000', gen)
        self.assertTrue(self.fx.our_init_running.exists())
        # drift blocks recovery and review
        cfg = self.fx.autorate_config
        cfg.write_text(cfg.read_text().replace("option download_base '90000'", "option download_base '80000'"))
        r = self.review('update', opts(dl=('20', '80', '100')))
        self.assertFalse(r['can_apply'])
        self.assertTrue(any('changed outside EasyWRT' in b for b in r['blockers']), r)
        rec3 = self.fx.run_autorate('recover', {'confirm': True})
        self.assertFalse(rec3['ok'])

    def test_external_hand_installed_is_read_only_and_blocks_second_controller(self):
        self.fx.write_autorate_init(running=True, enabled=True)
        cfg = self.fx.write_autorate_config(
            instance='primary',
            content="dl_if='ifb4eth0'\nul_if='eth0'\n"
                    "min_dl_shaper_rate_kbps=10000\nbase_dl_shaper_rate_kbps=50000\n"
                    "max_dl_shaper_rate_kbps=100000\nmin_ul_shaper_rate_kbps=2000\n"
                    "base_ul_shaper_rate_kbps=10000\nmax_ul_shaper_rate_kbps=20000\n")
        before = cfg.read_text()
        st = self.fx.run_autorate('status')
        self.assertTrue(st['external'])
        self.assertEqual(st['instances'], [])
        wan = [w for w in st['wans'] if w['wan'] == 'wan'][0]
        self.assertEqual(wan['state'], 'external')
        self.assertFalse(wan['managed'])
        self.assertTrue(wan['external'])
        self.assertEqual(wan['external']['instance'], 'primary')
        r = self.review('enable', opts())
        self.assertFalse(r['can_apply'])
        self.assertTrue(any('cake-autorate is already installed' in b for b in r['blockers']), r)
        # our backend never writes external files or starts our service
        self.assertFalse(self.fx.our_conf_dir.exists())
        self.assertEqual(cfg.read_text(), before)
        self.assertNotIn('easywrt-cake-autorate restart', self.fx.init_log.read_text()
                         if self.fx.init_log.exists() else '')
        # sqm.uc still refuses changes while external controller runs
        sr = self.fx.run('review', 'update', {'wan': 'wan', 'download': '80', 'upload': '16'})
        self.assertFalse(sr['can_apply'])
        self.assertTrue(any('cake-autorate' in b for b in sr['blockers']), sr)
        # disabling nothing for external wan does not touch it
        d = self.review('disable', {'wan': 'wan'})
        self.assertFalse(d['can_apply'])
        self.assertEqual(cfg.read_text(), before)

    def test_kept_config_without_ownership_is_off_and_can_be_turned_on(self):
        self.fx.autorate_config.parent.mkdir(parents=True, exist_ok=True)
        self.fx.autorate_config.write_text(
            "config autorate 'ew_wan'\n"
            "\toption wan 'wan'\n"
            "\toption enabled '0'\n"
            "\toption easywrt_kept '1'\n"
            "\toption download_min '25000'\n"
            "\toption download_base '90000'\n"
            "\toption download_max '120000'\n"
            "\toption upload_min '5000'\n"
            "\toption upload_base '18000'\n"
            "\toption upload_max '30000'\n")
        st = self.fx.run_autorate('status')
        self.assertIsNone(st['problem'])
        self.assertFalse(st['external'])
        self.assertFalse(st['enabled'])
        wan = [w for w in st['wans'] if w['wan'] == 'wan'][0]
        self.assertEqual(wan['state'], 'off')
        self.assertTrue(wan['kept'])
        self.assertFalse(wan['enabled'])
        self.assertEqual(wan['options']['download'],
                         {'min': '25', 'base': '90', 'max': '120'})
        self.assertEqual(wan['options']['upload'],
                         {'min': '5', 'base': '18', 'max': '30'})
        r = self.review('enable', opts())
        self.assertTrue(r['can_apply'], r)
        a = self.fx.run_autorate('apply', 'enable', dict(
            opts(), base=r['base'], confirm=True))
        self.assertTrue(a['ok'], a)
        cfg = self.fx.autorate_config.read_text()
        self.assertIn("option enabled '1'", cfg)
        self.assertIn("option download_base '90000'", cfg)
        self.assertIn('ew_wan', self.fx.ownership()['services']['autorate']['wans'])
        st = self.fx.run_autorate('status')
        self.assertIsNone(st['problem'])
        self.assertTrue(st['enabled'])
        self.assertTrue(st['running'])

    def test_instance_limit_allows_enabling_an_existing_kept_section(self):
        def kept(sid, wan):
            return (
                f"config autorate '{sid}'\n"
                f"\toption wan '{wan}'\n"
                f"\toption instance '{sid}'\n"
                "\toption enabled '0'\n"
                "\toption easywrt_kept '1'\n"
                "\toption download_min '25000'\n"
                "\toption download_base '90000'\n"
                "\toption download_max '120000'\n"
                "\toption upload_min '5000'\n"
                "\toption upload_base '18000'\n"
                "\toption upload_max '30000'\n")
        sections = [kept('ew_wan', 'wan')]
        for i in range(31):
            sections.append(kept(f'kept{i}', f'kept{i}'))
        self.fx.autorate_config.parent.mkdir(parents=True, exist_ok=True)
        self.fx.autorate_config.write_text(''.join(sections))
        r = self.review('enable', opts())
        self.assertTrue(r['can_apply'], r)
        self.apply('enable', opts())
        self.fx.make_owned_sqm(wan='wan2', download='50000', upload='10000')
        r = self.review('enable', opts(wan='wan2'))
        self.assertFalse(r['can_apply'], r)
        self.assertTrue(any('Too many Automatic speed' in b for b in r['blockers']), r)

    def test_wan_renamed_can_still_be_turned_off_and_blocks_new_enable(self):
        self.enable()
        text = self.fx.network_config.read_text()
        text = text.replace("config interface 'wan'", "config interface 'wanold'")
        text = text.replace("list network 'wan'", "list network 'wanold'")
        self.fx.network_config.write_text(text)
        self.fx.firewall_config.write_text(
            self.fx.firewall_config.read_text().replace("list network 'wan'", "list network 'wanold'"))
        st = self.fx.run_autorate('status')
        old = [w for w in st['wans'] if w['wan'] == 'wan'][0]
        self.assertTrue(old['enabled'])
        self.assertEqual(old['state'], 'stopped')
        r = self.review('disable', {'wan': 'wan'})
        self.assertTrue(r['can_apply'], r)
        a = self.fx.run_autorate('disable', dict({'wan': 'wan'}, base=r['base'], confirm=True))
        self.assertTrue(a['ok'], a)
        self.assertFalse((self.fx.our_conf_dir / 'config.ew_wan.sh').exists())
        # enabling old wan name is refused because it no longer exists
        r2 = self.review('enable', opts(wan='wan'))
        self.assertFalse(r2['can_apply'])

    def test_crash_recovery_and_boot_order_contract(self):
        # supervisor restores fixed rates on child exit and on stop
        sup = SUPERVISOR.read_text()
        self.assertIn('restore_fixed', sup)
        self.assertIn('SQM_INIT=/etc/init.d/sqm', sup)
        self.assertIn('"$SQM_INIT" restart', sup)
        self.assertIn("trap 'cleanup_all' TERM INT HUP", sup)
        self.assertIn("ip -o addr show dev", sup)
        self.assertIn("grep -Eq ' (inet|inet6) '", sup)
        self.assertIn('ifup-${inst#ew_}', sup)
        self.assertIn('IFUP_WAIT=15', sup)
        self.assertIn('qdisc show dev', sup)
        # generated config removed -> supervisor stops instance and restores fixed
        self.assertIn('stop_instance', sup)
        # init starts at boot only if enabled and config exists
        init = INIT.read_text()
        self.assertIn('config.ew_*.sh', init)
        self.assertIn('start_service()', init)
        self.assertIn('has_config || return 0', init)
        self.assertIn('START=97', init)
        self.assertIn('procd_open_instance', init)
        self.assertIn('respawn 3600 5 5', init)
        # error file surfaces as last_error
        self.enable()
        self.fx.our_run_dir.mkdir(parents=True, exist_ok=True)
        (self.fx.our_run_dir / 'ew_wan.error').write_text('cake-autorate exited\n')
        st = self.fx.run_autorate('status')
        wan = [w for w in st['wans'] if w['wan'] == 'wan'][0]
        self.assertEqual(wan['last_error'], 'cake-autorate exited')

    def test_suggested_respects_one_mbit_minimum(self):
        o = {'wan': 'wan', 'download': '2', 'upload': '1'}
        r = self.fx.run('review', 'update', o)
        self.assertTrue(r['can_apply'], r)
        a = self.fx.run('apply', 'update', dict(o, base=r['base'], confirm=True))
        self.assertTrue(a['ok'], a)
        st = self.fx.run_autorate('status')
        wan = [w for w in st['wans'] if w['wan'] == 'wan'][0]
        self.assertEqual(wan['suggested'], {
            'download': { 'highest': '2', 'normal': '1.6', 'lowest': '1' },
            'upload': { 'highest': '1', 'normal': '1', 'lowest': '1' }
        })

    def test_apply_requires_confirm_and_fresh_base(self):
        r = self.review('enable', opts())
        a = self.fx.run_autorate('apply', 'enable', dict(opts(), base=r['base']))
        self.assertFalse(a['ok'])
        self.assertEqual(a['error'], 'confirmation_required')
        a = self.fx.run_autorate('apply', 'enable', dict(opts(), base='0' * 64, confirm=True))
        self.assertFalse(a['ok'])
        self.assertEqual(a['error'], 'stale')
        self.assertFalse(self.fx.autorate_config.exists())
        # recover requires confirm
        rec = self.fx.run_autorate('recover', {})
        self.assertFalse(rec['ok'])

    def test_linebreak_names_rejected_and_generated_config_quoted(self):
        for bad in ('wan\n', 'wan\r', 'wan\noption enabled 1', 'wan\r\n'):
            r = self.review('enable', opts(wan=bad))
            self.assertFalse(r['can_apply'], (bad, r))
            self.assertTrue(r['blockers'], (bad, r))
        # interface/device linebreak must be rejected too
        self.fx.network_config.write_text(
            "config interface 'wan'\n\toption proto 'dhcp'\n"
            "\toption device 'eth0\rul_if=evil'\n")
        r = self.review('enable', opts())
        self.assertFalse(r['can_apply'], r)
        self.assertTrue(r['blockers'], r)
        # normal values are quoted in the generated shell file
        self.fx.write_network()
        self.enable()
        gen = (self.fx.our_conf_dir / 'config.ew_wan.sh').read_text()
        self.assertIn("dl_if='ifb4eth0'", gen)
        self.assertIn("ul_if='eth0'", gen)
        self.assertNotIn('ul_if=eth0', gen)

    def test_supervisor_tick_and_bounded_stop_contract(self):
        sup = SUPERVISOR.read_text()
        self.assertIn('TICK=$((TICK + 5))', sup)
        self.assertNotIn('TICK=$((TICK + 1))', sup)
        self.assertIn('STOP_DEADLINE=$(( $(now_sec) + 5 ))', sup)
        self.assertIn('limit=$((now + 2))', sup)
        self.assertIn('kill -KILL', sup)
        self.assertIn('wait "$pid"', sup)
        self.assertIn('pgid_leader', sup)
        self.assertIn('restore_fixed', sup)

    def test_sqm_disable_checks_before_switching_autorate_off(self):
        self.enable()
        # missing confirmation must not turn Automatic speed off
        r = self.fx.run('disable', {'wan': 'wan'})
        self.assertFalse(r['ok'], r)
        self.assertTrue(self.fx.run_autorate('status')['enabled'])
        # stale base must not turn Automatic speed off
        r = self.fx.run('disable', {'wan': 'wan', 'base': '0' * 64, 'confirm': True})
        self.assertFalse(r['ok'], r)
        self.assertTrue(self.fx.run_autorate('status')['enabled'])
        self.assertTrue((self.fx.our_conf_dir / 'config.ew_wan.sh').exists())

    def test_rpcd_defers_slow_autorate_operations(self):
        src = RPCD.read_text()
        self.assertIn('launch_job', src)
        self.assertNotIn('defer(', src)
        self.assertNotIn("import { apply", src)
        acl = json.loads(ACL.read_text())['easywrt-autorate']
        self.assertNotIn('file', acl.get('write', {}))
        self.assertTrue((OVERLAY / 'usr/libexec/easywrt-autorate-rpc').is_file())
        self.assertFalse((OVERLAY / 'etc/init.d/easywrt-autorate-job').exists())
        helper = (OVERLAY / 'usr/libexec/easywrt-autorate-rpc').read_text()
        self.assertIn('__job', helper)
        self.assertIn('job_claim', helper)
        self.assertIn('__boot', INIT.read_text())

    def test_helper_rejects_invalid_or_oversized_payload(self):
        import subprocess
        for payload in ('{bad', '[]', 'null', '"x"', '[' + '0,' * 40000 + '0]'):
            p = subprocess.run([str(self.fx.job_helper), 'apply', payload],
                               capture_output=True, text=True, timeout=20)
            self.assertEqual(p.returncode, 0, p.stderr)
            r = json.loads(p.stdout.strip().splitlines()[-1])
            self.assertFalse(r.get('ok'), (payload[:40], r))
            self.assertEqual(r.get('error'), 'payload')
        self.assertFalse((self.fx.job_dir / 'job.json').exists())


    def test_disable_restarts_sqm_and_reports_when_fixed_rates_not_restored(self):
        self.enable()
        self.fx.init_log.write_text('')
        (self.fx.root / 'fail-tc').write_text('1')
        r = self.review('disable', {'wan': 'wan'})
        self.assertTrue(r['can_apply'], r)
        a = self.fx.run_autorate('disable', dict({'wan': 'wan'}, base=r['base'], confirm=True))
        self.assertFalse(a['ok'], a)
        self.assertEqual(a['error'], 'service')
        self.assertIn('restart', self.fx.init_log.read_text().splitlines())
        st = self.fx.run_autorate('status')
        self.assertTrue(st['enabled'], a)
        self.assertTrue(st['running'], a)

    def test_disable_removed_wan_still_checks_external_running(self):
        self.enable()
        self.fx.network_config.write_text('')
        r = self.review('disable', {'wan': 'wan'})
        self.assertTrue(r['can_apply'], r)
        self.fx.write_autorate_init(running=True, enabled=True)
        self.fx.write_autorate_config(instance='primary', content="dl_if='ifb4eth1'\nul_if='eth1'\n")
        self.fx.make_autorate_run_dir('primary')
        r = self.review('disable', {'wan': 'wan'})
        self.assertFalse(r['can_apply'], r)
        self.assertTrue(any('cake-autorate is already running' in b for b in r['blockers']), r)


if __name__ == '__main__':
    unittest.main()
