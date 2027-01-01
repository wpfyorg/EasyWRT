"""Inspect isolated native pilot packages and safe failure behavior."""
from io import BytesIO
from pathlib import Path
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
OVERLAY = ROOT / 'overlay'
PILOT = {
    'etc/config/cortex-speedtest',
    'etc/init.d/cortex-speedtest',
    'usr/sbin/cortex-speedtest',
    'usr/share/rpcd/acl.d/cortex-speedtest.json',
    'usr/share/rpcd/ucode/cortex-speedtest.uc',
    'usr/share/ucode/cortex/speedtest.uc',
    'www/luci-static/resources/cortex/speedtest.js',
}
MULTIAP = {
    'etc/init.d/easywrt-aps',
    'usr/libexec/easywrt-ap-poll',
    'usr/libexec/easywrt-mesh-recover',
    'usr/libexec/easywrt-ap-report.uc',
    'usr/share/easywrt/ap-enroll.sh',
    'usr/share/easywrt/ap-revoke.sh',
    'usr/share/luci/menu.d/easywrt-multiap.json',
    'usr/share/rpcd/acl.d/easywrt-aps.json',
    'usr/share/rpcd/ucode/easywrt-aps.uc',
    'www/luci-static/resources/cortex/accesspoints.js',
    'www/luci-static/resources/view/cortex/set/accesspoints.js',
}
WIFI = {
    'etc/config/easywrt-wifi',
    'etc/init.d/easywrt-wifi-schedule',
    'usr/sbin/easywrt-wifi-schedule',
    'usr/share/luci/menu.d/easywrt-wifi.json',
    'usr/share/rpcd/acl.d/easywrt-wifi.json',
    'usr/share/rpcd/ucode/easywrt-wifi.uc',
    'usr/share/ucode/cortex/wifischedule.uc',
    'www/luci-static/resources/cortex/radio.js',
    'www/luci-static/resources/cortex/repeater.js',
    'www/luci-static/resources/cortex/repeaterui.js',
    'www/luci-static/resources/cortex/wifiwan.js',
    'www/luci-static/resources/cortex/wifiwanui.js',
    'www/luci-static/resources/view/cortex/set/wifi.js',
}
ADGUARD = {
    'usr/libexec/easywrt-adguard-account',
    'usr/libexec/easywrt-dns-probe',
    'usr/share/luci/menu.d/easywrt-adguard.json',
    'usr/share/rpcd/acl.d/easywrt-protection.json',
    'usr/share/rpcd/ucode/easywrt-protection.uc',
    'usr/share/ucode/cortex/adguard_lifecycle.uc',
    'usr/share/ucode/cortex/blocking.uc',
    'usr/share/ucode/cortex/dns_lifecycle.uc',
    'www/luci-static/resources/view/cortex/set/protection.js',
}
USTEER = {
    'usr/share/luci/menu.d/easywrt-usteer.json',
    'usr/share/rpcd/acl.d/easywrt-profiles.json',
    'usr/share/rpcd/ucode/easywrt-usteer.uc',
    'usr/share/ucode/cortex/usteer_lifecycle.uc',
    'www/luci-static/resources/cortex/profiles.js',
    'www/luci-static/resources/cortex/steering-form.css',
    'www/luci-static/resources/view/cortex/set/profiles.js',
}
TRAFFIC = {
    'www/luci-static/resources/cortex/nlbw.js',
    'etc/init.d/easywrt-nlbwmon-watchdog',
    'usr/libexec/easywrt-nlbwmon-watchdog',
    'usr/libexec/easywrt-traffic-persist',
    'usr/share/rpcd/acl.d/easywrt-traffic.json',
}
LATENCY = {
    'etc/config/cortex-latency',
    'etc/init.d/cortex-latency',
    'usr/sbin/cortex-latency',
    'usr/share/rpcd/acl.d/cortex-latency.json',
    'usr/share/rpcd/ucode/cortex-latency.uc',
    'usr/share/ucode/cortex/latency.uc',
    'www/luci-static/resources/cortex/latency.js',
}
CLIENTID_FIXED = {
    'etc/init.d/cortex-clientid',
    'usr/sbin/cortex-clientid',
    'usr/share/cortex-clientid/oui.gz',
    'usr/share/rpcd/acl.d/cortex-clientid.json',
    'usr/share/rpcd/ucode/cortex-clientid.uc',
}
CHANAI = {
    'etc/config/cortex-chanai',
    'etc/init.d/cortex-chanai',
    'usr/sbin/cortex-chanai',
    'usr/share/rpcd/acl.d/cortex-chanai.json',
    'usr/share/rpcd/ucode/cortex-chanai.uc',
    'usr/share/ucode/cortex/chanai.uc',
    'usr/share/ucode/cortex/chanai/engine.uc',
    'usr/share/ucode/cortex/chanai/sys.uc',
    'www/luci-static/resources/cortex/chanai.js',
    'www/luci-static/resources/cortex/chanai.css',
    'www/luci-static/resources/view/cortex/set/chanai.js',
    'usr/share/luci/menu.d/easywrt-chanai.json',
}
DNS_ACTIVITY = {
    'etc/init.d/easywrt-activity',
    'usr/libexec/easywrt-activity.uc',
    'usr/libexec/easywrt-adguard.uc',
    'usr/libexec/easywrt-dns-control',
    'usr/share/easywrt/activity.json',
    'usr/share/easywrt/device-apps.uc',
    'usr/share/easywrt/activity-notices.txt',
    'usr/share/easywrt/device-apps.uc',
    'usr/share/rpcd/acl.d/easywrt-activity.json',
    'usr/share/rpcd/ucode/easywrt-activity.uc',
    'www/luci-static/resources/cortex/activity.js',
    'www/luci-static/resources/view/cortex/set/activity.js',
    'usr/share/luci/menu.d/easywrt-dns-activity.json',
}
HISTORY = {
    'www/luci-static/resources/cortex/history.js',
    'usr/share/rpcd/acl.d/easywrt-history.json',
}
ANALYTICS = {
    'etc/init.d/easywrt-analytics',
    'usr/libexec/easywrt-analytics.uc',
    'usr/share/rpcd/acl.d/easywrt-analytics.json',
    'usr/share/rpcd/ucode/easywrt-analytics.uc',
    'usr/share/ucode/cortex/analyticsstore.uc',
    'usr/share/ucode/cortex/devicestate.uc',
    'usr/share/ucode/cortex/eventhistory.uc',
    'usr/share/ucode/cortex/geoip.uc',
    'usr/share/ucode/cortex/regional.uc',
    'www/luci-static/resources/cortex/regions.css',
    'www/luci-static/resources/cortex/regions.js',
    'www/luci-static/resources/cortex/regionmap.js',
}
CLOUD = {
    'etc/init.d/easywrt-cloud',
    'usr/libexec/easywrt-cloud.uc',
    'usr/share/ucode/cortex/cloud.uc',
    'usr/share/ucode/cortex/sync.uc',
    'www/luci-static/resources/cortex/cloud.js',
    'usr/share/rpcd/ucode/easywrt-cloud.uc',
    'usr/share/rpcd/acl.d/easywrt-cloud.json',
}
STORAGE = {
    'etc/hotplug.d/block/90-easywrt-storage',
    'usr/libexec/easywrt-storage.uc',
    'usr/libexec/easywrt-usb-prepare',
    'usr/share/rpcd/ucode/easywrt-storage.uc',
    'usr/share/rpcd/acl.d/easywrt-storage.json',
    'usr/share/ucode/cortex/storage.uc',
    'usr/share/ucode/cortex/usb.uc',
    'usr/share/ucode/cortex/prepare.uc',
    'www/luci-static/resources/cortex/storage.js',
    'www/luci-static/resources/cortex/storage.css',
    'www/luci-static/resources/view/cortex/set/storage.js',
    'usr/share/luci/menu.d/easywrt-storage.json',
}
SQM = {
    'etc/config/easywrt-autorate',
    'www/luci-static/resources/cortex/sqm.js',
    'usr/share/rpcd/acl.d/easywrt-sqm.json',
    'usr/share/rpcd/ucode/easywrt-sqm.uc',
    'usr/share/ucode/cortex/sqm.uc',
    'etc/init.d/easywrt-cake-autorate',
    'etc/hotplug.d/iface/99-easywrt-cake-autorate',
    'usr/libexec/easywrt-cake-autorate',
    'usr/libexec/easywrt-autorate-rpc',
    'usr/lib/easywrt-cake-autorate/LICENCE.md',
    'usr/lib/easywrt-cake-autorate/README.easywrt.md',
    'usr/lib/easywrt-cake-autorate/cake-autorate.sh',
    'usr/lib/easywrt-cake-autorate/defaults.sh',
    'usr/lib/easywrt-cake-autorate/lib.sh',
    'usr/share/rpcd/acl.d/easywrt-autorate.json',
    'usr/share/rpcd/ucode/easywrt-autorate.uc',
    'usr/share/ucode/cortex/autorate_scan.uc',
    'usr/share/ucode/cortex/sqm_autorate.uc',
    'usr/share/ucode/cortex/sqm_job.uc',
}
PARENTAL = {
    'etc/init.d/easywrt-parental',
    'usr/libexec/easywrt-parental',
    'usr/share/ucode/cortex/parental.uc',
    'usr/share/ucode/cortex/parental_adguard.uc',
    'usr/share/rpcd/ucode/easywrt-parental.uc',
    'usr/share/rpcd/acl.d/easywrt-parental.json',
    'usr/share/luci/menu.d/easywrt-parental.json',
    'www/luci-static/resources/view/cortex/set/parental.js',
}
VPN = {
    'usr/share/luci/menu.d/easywrt-vpn.json',
    'usr/share/rpcd/acl.d/easywrt-vpn.json',
    'www/luci-static/resources/cortex/wg.js',
    'www/luci-static/resources/view/cortex/set/vpn.js',
}
MULTIWAN = {
    'etc/config/cortex-multiwan',
    'etc/init.d/cortex-multiwan',
    'usr/sbin/cortex-multiwan',
    'usr/share/rpcd/acl.d/cortex-multiwan.json',
    'usr/share/rpcd/ucode/cortex-multiwan.uc',
    'usr/share/ucode/cortex/multiwan.uc',
    'www/luci-static/resources/cortex/multiwan.js',
}
NOTIFY = {
    'etc/config/easywrt-notify',
    'etc/init.d/easywrt-notify',
    'usr/sbin/easywrt-notify',
    'usr/share/luci/menu.d/easywrt-notify.json',
    'usr/share/rpcd/acl.d/easywrt-notify.json',
    'usr/share/rpcd/ucode/easywrt-notify.uc',
    'usr/share/ucode/cortex/notify.uc',
    'www/luci-static/resources/view/cortex/set/notify.js',
}
ADMINS = {
    'etc/config/easywrt-admins',
    'usr/share/luci/menu.d/easywrt-admins.json',
    'usr/share/rpcd/acl.d/easywrt-admins.json',
    'usr/share/rpcd/ucode/easywrt-admins.uc',
    'usr/share/ucode/cortex/admins.uc',
    'www/luci-static/resources/view/cortex/admins.js',
}
NEW_PACKAGES = {
    'traffic': ('easywrt-addon-traffic', ['luci-theme-easywrt'], [], TRAFFIC),
    'latency': ('easywrt-addon-latency', ['luci-theme-easywrt'],
                ['/etc/config/cortex-latency'], LATENCY),
    'clientid': ('easywrt-addon-clientid', ['luci-theme-easywrt'], [], CLIENTID_FIXED),
    'chanai': ('easywrt-addon-chanai', ['luci-theme-easywrt', 'easywrt-wifi'],
               ['/etc/config/cortex-chanai'], CHANAI),
    'dns-activity': ('easywrt-addon-dns-activity', ['luci-theme-easywrt'], [], DNS_ACTIVITY),
    'history': ('easywrt-addon-history', ['luci-theme-easywrt'], [], HISTORY),
    'analytics': ('easywrt-addon-analytics', ['luci-theme-easywrt'], [], ANALYTICS),
    'cloud': ('easywrt-addon-cloud', ['luci-theme-easywrt', 'easywrt-addon-storage'], [], CLOUD),
    'storage': ('easywrt-addon-storage', ['luci-theme-easywrt'], [], STORAGE),
    'sqm': ('easywrt-addon-sqm', ['luci-theme-easywrt'],
            ['/etc/config/easywrt-autorate'], SQM),
    'parental': ('easywrt-addon-parental', ['luci-theme-easywrt'], [], PARENTAL),
    'vpn': ('easywrt-addon-vpn', ['luci-theme-easywrt'], [], VPN),
    'multiwan': ('easywrt-addon-multiwan', ['luci-theme-easywrt'],
                 ['/etc/config/cortex-multiwan'], MULTIWAN),
    'notify': ('easywrt-addon-notify', ['luci-theme-easywrt'],
               ['/etc/config/easywrt-notify'], NOTIFY),
    'admins': ('easywrt-addon-admins', ['luci-theme-easywrt'],
               ['/etc/config/easywrt-admins'], ADMINS),
}


def read_ipk(path):
    with tarfile.open(path, 'r:gz') as outer:
        files = {}
        for member in outer:
            if member.isfile():
                name = member.name[2:] if member.name.startswith('./') else member.name
                files[name] = outer.extractfile(member).read()
        for name in ('debian-binary', 'control.tar.gz', 'data.tar.gz'):
            if name not in files:
                raise AssertionError(f'{path}: missing {name}')
        meta_bytes = files['control.tar.gz']
        data_bytes = files['data.tar.gz']

    def members(raw):
        result = {}
        with tarfile.open(fileobj=BytesIO(raw), mode='r:gz') as tar:
            for member in tar:
                if not member.isfile():
                    continue
                name = member.name[2:] if member.name.startswith('./') else member.name
                result[name] = (member.mode, tar.extractfile(member).read())
        return result

    meta = members(meta_bytes)
    data = members(data_bytes)
    control = {}
    for line in meta['control'][1].decode().splitlines():
        if ': ' in line:
            key, value = line.split(': ', 1)
            control[key] = value
    conffiles = [line for line in meta['conffiles'][1].decode().splitlines() if line]
    return control, conffiles, meta, data


class PilotNativeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.out = Path(cls.tmp.name) / 'out'
        cls.env = os.environ.copy()
        cls.env.pop('APK', None)
        cls.result = subprocess.run(
            [sys.executable, 'packaging/build-pilot.py', '--output', str(cls.out)],
            cwd=ROOT, env=cls.env, capture_output=True, text=True)
        if cls.result.returncode:
            raise AssertionError(cls.result.stderr)
        cls.catalog_signed = shutil.which('openssl') is not None

    def test_ipk_payloads_partition_overlay(self):
        if not self.catalog_signed:
            self.skipTest('openssl unavailable for catalog signing')
        expected = {p.relative_to(OVERLAY).as_posix() for p in OVERLAY.rglob('*') if p.is_file()}
        version = subprocess.check_output(['sh', ROOT / 'install.sh', '--version'], text=True).strip()
        clientid = CLIENTID_FIXED | {
            p.relative_to(OVERLAY).as_posix()
            for p in (OVERLAY / 'usr/share/ucode/cortex/clientid').glob('*.uc')}
        core_control, core_conf, _, core = read_ipk(
            self.out / f'luci-theme-easywrt_{version}_all.ipk')
        addon_control, addon_conf, _, addon = read_ipk(
            self.out / f'easywrt-addon-speedtest_{version}_all.ipk')
        multiap_control, multiap_conf, _, multiap = read_ipk(
            self.out / f'easywrt-multiap_{version}_all.ipk')
        wifi_control, wifi_conf, _, wifi = read_ipk(
            self.out / f'easywrt-wifi_{version}_all.ipk')
        adguard_control, adguard_conf, _, adguard = read_ipk(
            self.out / f'easywrt-addon-adguard_{version}_all.ipk')
        usteer_control, usteer_conf, _, usteer = read_ipk(
            self.out / f'easywrt-addon-usteer_{version}_all.ipk')
        catalog_control, catalog_conf, _, catalog = read_ipk(
            self.out / f'easywrt-pilot-catalog_{version}_all.ipk')
        new_data = {}
        for key, (pkg, depends, conf, files) in NEW_PACKAGES.items():
            control, conf_files, _, data = read_ipk(
                self.out / f'{pkg}_{version}_all.ipk')
            if key == 'clientid':
                files = clientid
            self.assertEqual(set(data), files, key)
            self.assertEqual(control['Package'], pkg)
            self.assertEqual(control['Depends'], ', '.join(depends))
            self.assertEqual(conf_files, conf)
            new_data[key] = (control, conf_files, data)
        self.assertEqual(set(addon), PILOT)
        self.assertEqual(set(multiap), MULTIAP)
        self.assertEqual(set(wifi), WIFI)
        self.assertEqual(set(adguard), ADGUARD)
        self.assertEqual(set(usteer), USTEER)
        all_modules = (addon, multiap, wifi, adguard, usteer,
                       *(item[2] for item in new_data.values()))
        owned = set().union(*map(set, all_modules))
        groups = (core,) + all_modules
        self.assertEqual(set(core), expected - owned)
        for i, left in enumerate(groups):
            for right in groups[i + 1:]:
                self.assertFalse(set(left) & set(right))
        self.assertEqual(owned | set(core), expected)
        self.assertIn('usr/share/ucode/cortex/service_ownership.uc', core)
        self.assertIn('usr/share/ucode/cortex/common.uc', core)
        self.assertIn('usr/libexec/easywrt-addons-job', core)
        self.assertNotIn('usr/share/ucode/cortex/adguard_lifecycle.uc', core)
        self.assertNotIn('usr/share/ucode/cortex/dns_lifecycle.uc', core)
        self.assertNotIn('usr/share/ucode/cortex/usteer_lifecycle.uc', core)
        self.assertNotIn('usr/libexec/easywrt-dns-probe', core)
        merged = {name: item for group in all_modules for name, item in group.items()}
        for name, (mode, data) in {**core, **merged}.items():
            if name == 'usr/libexec/easywrt-services':
                for token in (b'speedtest', b'easywrt-aps', b'easywrt-cloud',
                              b'easywrt-activity', b'easywrt-nlbwmon-watchdog',
                              b'clientid', b'latency', b'chanai'):
                    self.assertNotIn(token, data)
                self.assertIn(b'easywrt-update', data)
                self.assertIn(b'start_one live', data)
            else:
                self.assertEqual(data, (OVERLAY / name).read_bytes(), name)
            executable = name.startswith(('etc/uci-defaults/', 'etc/init.d/', 'usr/sbin/', 'usr/libexec/'))
            self.assertEqual(mode, 0o755 if executable else 0o644, name)
        self.assertEqual(core_control['Package'], 'luci-theme-easywrt')
        self.assertEqual(addon_control['Package'], 'easywrt-addon-speedtest')
        self.assertEqual(multiap_control['Package'], 'easywrt-multiap')
        self.assertEqual(wifi_control['Package'], 'easywrt-wifi')
        self.assertEqual(adguard_control['Package'], 'easywrt-addon-adguard')
        self.assertEqual(usteer_control['Package'], 'easywrt-addon-usteer')
        self.assertEqual(catalog_control['Package'], 'easywrt-pilot-catalog')
        for control in (core_control, addon_control, multiap_control, wifi_control,
                        adguard_control, usteer_control, catalog_control):
            self.assertEqual(control['Version'], version)
        self.assertEqual(addon_control['Depends'], 'luci-theme-easywrt')
        self.assertEqual(multiap_control['Depends'], 'luci-theme-easywrt, easywrt-wifi')
        self.assertEqual(wifi_control['Depends'], 'luci-theme-easywrt')
        self.assertEqual(adguard_control['Depends'], 'luci-theme-easywrt')
        self.assertEqual(usteer_control['Depends'], 'luci-theme-easywrt, easywrt-wifi')
        self.assertEqual(catalog_control['Depends'], 'luci-theme-easywrt')
        self.assertIn('luci-base', core_control['Depends'])
        self.assertNotIn('/etc/config/cortex-speedtest', core_conf)
        self.assertEqual(addon_conf, ['/etc/config/cortex-speedtest'])
        self.assertEqual(multiap_conf, [])
        self.assertNotIn('/etc/config/easywrt-wifi', core_conf)
        self.assertEqual(wifi_conf, ['/etc/config/easywrt-wifi'])
        self.assertEqual(adguard_conf, [])
        self.assertEqual(usteer_conf, [])
        self.assertEqual(catalog_conf, [])
        self.assertIn('etc/easywrt/addons-catalog.json', catalog)
        self.assertIn('etc/easywrt/addons-catalog.json.sig', catalog)
        self.assertIn('etc/easywrt/addons.pub', catalog)
        self.assertIn(f'etc/easywrt/addons/luci-theme-easywrt_{version}_all.ipk', catalog)
        self.assertIn(f'etc/easywrt/addons/easywrt-addon-speedtest_{version}_all.ipk', catalog)
        catalog_doc = json.loads(catalog['etc/easywrt/addons-catalog.json'][1])
        expected_keys = {'speedtest', 'adguard', 'usteer', 'wifi', 'multiap'} | set(NEW_PACKAGES)
        self.assertEqual(set(catalog_doc['packages']), expected_keys)
        self.assertEqual(catalog_doc['recovery']['package'], 'luci-theme-easywrt')
        packages = [('luci-theme-easywrt', 'luci-theme-easywrt')]
        packages += [(key, entry['package']) for key, entry in catalog_doc['packages'].items()]
        for key, pkg in packages:
            ipk = f'{pkg}_{version}_all.ipk'
            self.assertIn(f'etc/easywrt/addons/{ipk}', catalog)
            if key == 'luci-theme-easywrt':
                self.assertEqual(catalog_doc['recovery']['ipk']['file'], ipk)
            else:
                self.assertEqual(catalog_doc['packages'][key]['ipk']['file'], ipk)
        for key, (pkg, depends, _, _) in NEW_PACKAGES.items():
            self.assertEqual(catalog_doc['packages'][key]['depends'], depends)
        if (self.out / f'luci-theme-easywrt-{version}.apk').is_file():
            for key, pkg in packages:
                apk = f'{pkg}-{version}.apk'
                self.assertIn(f'etc/easywrt/addons/{apk}', catalog)
                if key == 'luci-theme-easywrt':
                    self.assertEqual(catalog_doc['recovery']['apk']['file'], apk)
                else:
                    self.assertEqual(catalog_doc['packages'][key]['apk']['file'], apk)

    def test_ipk_lifecycle_scripts(self):
        if not self.catalog_signed:
            self.skipTest('openssl unavailable for catalog signing')
        version = subprocess.check_output(['sh', ROOT / 'install.sh', '--version'], text=True).strip()
        _, _, core_meta, _ = read_ipk(self.out / f'luci-theme-easywrt_{version}_all.ipk')
        _, _, addon_meta, _ = read_ipk(self.out / f'easywrt-addon-speedtest_{version}_all.ipk')
        _, _, multiap_meta, _ = read_ipk(self.out / f'easywrt-multiap_{version}_all.ipk')
        _, _, wifi_meta, _ = read_ipk(self.out / f'easywrt-wifi_{version}_all.ipk')
        _, _, adguard_meta, _ = read_ipk(self.out / f'easywrt-addon-adguard_{version}_all.ipk')
        _, _, usteer_meta, _ = read_ipk(self.out / f'easywrt-addon-usteer_{version}_all.ipk')
        _, _, catalog_meta, _ = read_ipk(self.out / f'easywrt-pilot-catalog_{version}_all.ipk')
        for script in ('preinst', 'postinst', 'prerm', 'postrm'):
            self.assertEqual(core_meta[script][0], 0o755)
        for script in ('postinst', 'prerm', 'postrm'):
            self.assertEqual(addon_meta[script][0], 0o755)
            self.assertEqual(multiap_meta[script][0], 0o755)
            self.assertEqual(wifi_meta[script][0], 0o755)
            self.assertEqual(adguard_meta[script][0], 0o755)
            self.assertEqual(usteer_meta[script][0], 0o755)
            self.assertEqual(catalog_meta[script][0], 0o755)
        self.assertIn('EASYWRT_PILOT_EVIDENCE=fresh', core_meta['postinst'][1].decode())
        self.assertIn('upgrade|failed-upgrade|abort-upgrade|reinstall) action=upgrade', core_meta['postinst'][1].decode())
        self.assertIn('*) action=install', core_meta['postinst'][1].decode())
        self.assertIn('EASYWRT_PILOT_VERSION=', core_meta['preinst'][1].decode())
        self.assertIn('.easywrt-pilot-fresh', core_meta['preinst'][1].decode())
        self.assertEqual(core_meta['prerm'][1], (ROOT / 'packaging/deactivate.sh').read_bytes())
        self.assertEqual(core_meta['postrm'][1], (ROOT / 'packaging/removed.sh').read_bytes())
        postinst = addon_meta['postinst'][1].decode()
        prerm = addon_meta['prerm'][1].decode()
        postrm = addon_meta['postrm'][1].decode()
        self.assertIn('action=upgrade', postinst)
        self.assertIn('action=install', postinst)
        self.assertIn('EASYWRT_PILOT_ACTION=$action', postinst)
        self.assertIn('action=pre-upgrade', prerm)
        self.assertIn('action=remove', prerm)
        self.assertIn('action=post-remove', postrm)
        self.assertIn('remove_cron_tag', postrm)
        for script in (postinst, prerm, postrm):
            self.assertIn('cancel_active_test', script)
            self.assertIn('# cortex-speedtest', script)
        expected_actions = {'postinst': ('install', 'upgrade'),
                            'prerm': ('remove', 'pre-upgrade'),
                            'postrm': ('post-remove', 'pre-upgrade')}
        for script, actions in expected_actions.items():
            wifi_text = wifi_meta[script][1].decode()
            for action in actions:
                self.assertIn('action=' + action, wifi_text)
            self.assertIn('IPKG_INSTROOT', wifi_text)
            self.assertIn('reload_luci', wifi_text)
            self.assertNotIn('/etc/config/wireless', wifi_text)
        ap_postinst = multiap_meta['postinst'][1].decode()
        ap_prerm = multiap_meta['prerm'][1].decode()
        ap_postrm = multiap_meta['postrm'][1].decode()
        self.assertIn('action=upgrade', ap_postinst)
        self.assertIn('action=install', ap_postinst)
        self.assertIn('EASYWRT_PILOT_ACTION=$action', ap_postinst)
        self.assertIn('action=pre-upgrade', ap_prerm)
        self.assertIn('action=remove', ap_prerm)
        self.assertIn('action=post-remove', ap_postrm)
        for script in (ap_postinst, ap_prerm, ap_postrm):
            self.assertIn('tools_available', script)
            self.assertIn('/etc/init.d/easywrt-aps', script)
            self.assertIn('reload_luci', script)
            self.assertIn('IPKG_INSTROOT', script)
            self.assertNotIn('rm -rf "$base"', script)
        adguard_postinst = adguard_meta['postinst'][1].decode()
        adguard_prerm = adguard_meta['prerm'][1].decode()
        adguard_postrm = adguard_meta['postrm'][1].decode()
        for script in (adguard_postinst, adguard_prerm, adguard_postrm):
            self.assertIn('IPKG_INSTROOT', script)
            self.assertIn('reload_luci', script)
            self.assertNotIn('adguardhome restart', script)
            self.assertNotIn('/etc/config/wireless', script)
        self.assertIn('check_removal', adguard_prerm)
        self.assertIn('easywrt-protection', adguard_prerm)
        usteer_postinst = usteer_meta['postinst'][1].decode()
        usteer_prerm = usteer_meta['prerm'][1].decode()
        usteer_postrm = usteer_meta['postrm'][1].decode()
        for script in (usteer_postinst, usteer_prerm, usteer_postrm):
            self.assertIn('IPKG_INSTROOT', script)
            self.assertIn('reload_luci', script)
            self.assertNotIn('usteer enable', script)
            self.assertNotIn('usteer restart', script)
            self.assertNotIn('/etc/config/usteer', script)
        for key, (pkg, _, _, _) in NEW_PACKAGES.items():
            _, _, meta, _ = read_ipk(self.out / f'{pkg}_{version}_all.ipk')
            for script, actions in expected_actions.items():
                self.assertEqual(meta[script][0], 0o755, f'{key} {script}')
                text = meta[script][1].decode()
                for action in actions:
                    self.assertIn('action=' + action, text)
                self.assertIn('IPKG_INSTROOT', text)
                self.assertIn('reload_luci', text)
        traffic_text = read_ipk(self.out / f'easywrt-addon-traffic_{version}_all.ipk')[2]['postinst'][1].decode()
        self.assertIn('apk-new', traffic_text)
        self.assertIn('resolve_collision', traffic_text)
        self.assertNotIn('nlbwmon enable', traffic_text)
        self.assertNotIn('/etc/config/nlbwmon', traffic_text)
        latency_prerm = read_ipk(self.out / f'easywrt-addon-latency_{version}_all.ipk')[2]['prerm'][1].decode()
        self.assertIn('backup_config', latency_prerm)
        chanai_prerm = read_ipk(self.out / f'easywrt-addon-chanai_{version}_all.ipk')[2]['prerm'][1].decode()
        self.assertIn('backup_config', chanai_prerm)
        dns_install = read_ipk(self.out / f'easywrt-addon-dns-activity_{version}_all.ipk')[2]['postinst'][1].decode()
        self.assertNotIn('easywrt-activity enable', dns_install)
        self.assertNotIn('easywrt-activity restart', dns_install)
        cloud_install = read_ipk(self.out / f'easywrt-addon-cloud_{version}_all.ipk')[2]['postinst'][1].decode()
        self.assertIn('config.json', cloud_install)
        self.assertIn('[ -s "$config" ]', cloud_install)
        for script in ('postinst', 'prerm', 'postrm'):
            core_text = core_meta[script][1].decode().lower()
            for token in ('speedtest', 'easywrt-aps', 'easywrt-cloud', 'easywrt-activity',
                          'easywrt-nlbwmon-watchdog', 'clientid', 'latency', 'chanai'):
                self.assertNotIn(token, core_text)

    def test_explicit_missing_apk_writes_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / 'out'
            env = self.env.copy()
            env['APK'] = str(Path(tmp) / 'missing-apk')
            result = subprocess.run(
                [sys.executable, 'packaging/build-pilot.py', '--output', str(out)],
                cwd=ROOT, env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('APK tool not found', result.stderr)
            self.assertFalse(out.exists())

    def test_failing_apk_leaves_no_partial_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / 'out'
            fake = Path(tmp) / 'apk'
            fake.write_text('#!/bin/sh\necho boom >&2\nexit 1\n')
            os.chmod(fake, 0o755)
            env = self.env.copy()
            env['APK'] = str(fake)
            result = subprocess.run(
                [sys.executable, 'packaging/build-pilot.py', '--output', str(out)],
                cwd=ROOT, env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('APK build failed', result.stderr)
            self.assertFalse(out.exists())

    def fake_apk(self, tmp, mode):
        path = Path(tmp) / 'apk'
        path.write_text('''#!/bin/sh
case "$1" in
  mkpkg)
    out=; prev=
    for arg in "$@"; do
      [ "$prev" = "-o" ] && out=$arg
      prev=$arg
    done
    [ -n "$out" ] && printf 'fake apk\\n' > "$out"
    exit 0 ;;
  verify) exit 0 ;;
  adbdump)
    [ "${FAKE_APK_MODE:-root}" = empty ] && exit 0
    printf 'name: fake\\n'
    case "${FAKE_APK_MODE:-root}" in
      root) printf '  user: root\\n  group: root\\n' ;;
      nonroot) printf '  user: 1000\\n  group: root\\n' ;;
      nonroot-group) printf '  user: root\\n  group: 1000\\n' ;;
      xattrs) printf '  xattrs:\\n  user: root\\n' ;;
      fail) echo boom >&2; exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
''')
        os.chmod(path, 0o755)
        return path

    def run_with_fake_apk(self, mode):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / 'out'
            env = self.env.copy()
            env['APK'] = str(self.fake_apk(tmp, mode))
            env['FAKE_APK_MODE'] = mode
            result = subprocess.run(
                [sys.executable, 'packaging/build-pilot.py', '--output', str(out)],
                cwd=ROOT, env=env, capture_output=True, text=True)
            return result, out.exists(), sorted(p.name for p in out.glob('*.apk'))

    def test_simulated_apk_root_ownership_publishes(self):
        result, exists, apks = self.run_with_fake_apk('root')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(exists)
        self.assertEqual(len(apks), 22 if self.catalog_signed else 21)

    def test_simulated_apk_rejects_unsafe_or_failed_inspection(self):
        for mode in ('nonroot', 'nonroot-group', 'xattrs', 'fail', 'empty'):
            with self.subTest(mode=mode):
                result, exists, apks = self.run_with_fake_apk(mode)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('ownership inspection failed', result.stderr)
                self.assertFalse(exists)
                self.assertEqual(apks, [])

    def test_refuses_public_dist_output(self):
        result = subprocess.run(
            [sys.executable, 'packaging/build-pilot.py', '--output', str(ROOT / 'dist')],
            cwd=ROOT, env=self.env, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Refusing to write pilot outputs', result.stderr)

    def test_missing_apk_is_reported(self):
        if shutil.which('apk'):
            self.skipTest('apk tool available')
        self.assertIn('APK packages skipped', self.result.stderr)
        self.assertFalse(list(self.out.glob('*.apk')))

    def test_apk_artifacts_when_tool_available(self):
        apk = shutil.which('apk')
        if not apk:
            self.skipTest('apk tooling unavailable')
        version = subprocess.check_output(['sh', ROOT / 'install.sh', '--version'], text=True).strip()
        core = self.out / f'luci-theme-easywrt-{version}.apk'
        addon = self.out / f'easywrt-addon-speedtest-{version}.apk'
        multiap = self.out / f'easywrt-multiap-{version}.apk'
        wifi = self.out / f'easywrt-wifi-{version}.apk'
        adguard = self.out / f'easywrt-addon-adguard-{version}.apk'
        usteer = self.out / f'easywrt-addon-usteer-{version}.apk'
        catalog = self.out / f'easywrt-pilot-catalog-{version}.apk'
        self.assertTrue(core.is_file())
        self.assertTrue(addon.is_file())
        self.assertTrue(multiap.is_file())
        self.assertTrue(wifi.is_file())
        self.assertTrue(adguard.is_file())
        self.assertTrue(usteer.is_file())
        if self.catalog_signed:
            self.assertTrue(catalog.is_file())
        dump = subprocess.check_output([apk, 'adbdump', str(core)], text=True)
        self.assertIn('name: luci-theme-easywrt', dump)
        self.assertIn('post-install:', dump)
        for line in dump.splitlines():
            if re.search(r'xattrs:| (user|group): ', line):
                self.assertTrue(line.endswith(': root'), line)
        dump = subprocess.check_output([apk, 'adbdump', str(addon)], text=True)
        self.assertIn('name: easywrt-addon-speedtest', dump)
        self.assertIn('- luci-theme-easywrt', dump)
        self.assertIn('pre-deinstall:', dump)
        for line in dump.splitlines():
            if re.search(r'xattrs:| (user|group): ', line):
                self.assertTrue(line.endswith(': root'), line)
        dump = subprocess.check_output([apk, 'adbdump', str(multiap)], text=True)
        self.assertIn('name: easywrt-multiap', dump)
        self.assertIn('- easywrt-wifi', dump)
        self.assertIn('- luci-theme-easywrt', dump)
        self.assertIn('pre-deinstall:', dump)
        for line in dump.splitlines():
            if re.search(r'xattrs:| (user|group): ', line):
                self.assertTrue(line.endswith(': root'), line)
        dump = subprocess.check_output([apk, 'adbdump', str(wifi)], text=True)
        self.assertIn('name: easywrt-wifi', dump)
        self.assertIn('- luci-theme-easywrt', dump)
        self.assertIn('pre-deinstall:', dump)
        for line in dump.splitlines():
            if re.search(r'xattrs:| (user|group): ', line):
                self.assertTrue(line.endswith(': root'), line)
        dump = subprocess.check_output([apk, 'adbdump', str(adguard)], text=True)
        self.assertIn('name: easywrt-addon-adguard', dump)
        self.assertIn('- luci-theme-easywrt', dump)
        self.assertIn('pre-deinstall:', dump)
        for line in dump.splitlines():
            if re.search(r'xattrs:| (user|group): ', line):
                self.assertTrue(line.endswith(': root'), line)
        dump = subprocess.check_output([apk, 'adbdump', str(usteer)], text=True)
        self.assertIn('name: easywrt-addon-usteer', dump)
        self.assertIn('- luci-theme-easywrt', dump)
        self.assertIn('- easywrt-wifi', dump)
        self.assertIn('pre-deinstall:', dump)
        for line in dump.splitlines():
            if re.search(r'xattrs:| (user|group): ', line):
                self.assertTrue(line.endswith(': root'), line)
        if self.catalog_signed:
            dump = subprocess.check_output([apk, 'adbdump', str(catalog)], text=True)
            self.assertIn('name: easywrt-pilot-catalog', dump)
            self.assertIn('- luci-theme-easywrt', dump)
            for line in dump.splitlines():
                if re.search(r'xattrs:| (user|group): ', line):
                    self.assertTrue(line.endswith(': root'), line)
        for key, (pkg, depends, _, _) in NEW_PACKAGES.items():
            apk_path = self.out / f'{pkg}-{version}.apk'
            self.assertTrue(apk_path.is_file(), key)
            dump = subprocess.check_output([apk, 'adbdump', str(apk_path)], text=True)
            self.assertIn(f'name: {pkg}', dump)
            if key == 'clientid':
                self.assertIn('name: oui.gz', dump)
            if key == 'sqm':
                self.assertIn('etc/config/easywrt-autorate', dump)
                self.assertIn(
                    'etc/apk/protected_paths.d/easywrt-addon-sqm.list', dump)
            for dep in depends:
                self.assertIn(f'- {dep}', dump)
            self.assertIn('pre-deinstall:', dump)
            for line in dump.splitlines():
                if re.search(r'xattrs:| (user|group): ', line):
                    self.assertTrue(line.endswith(': root'), line)


if __name__ == '__main__':
    unittest.main()
