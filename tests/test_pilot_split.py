"""Check that the isolated pilot build partitions the overlay exactly."""
import gzip
import json
from pathlib import Path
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
    'www/luci-static/resources/cortex/sqm.js',
    'usr/share/rpcd/acl.d/easywrt-sqm.json',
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


class PilotSplitTest(unittest.TestCase):
    def build(self, out):
        subprocess.run([sys.executable, 'packaging/build-pilot.py', '--output', str(out)],
                       cwd=ROOT, check=True, capture_output=True)

    def read(self, path):
        with tarfile.open(path) as archive:
            return {m.name: (m.mode, archive.extractfile(m).read()) for m in archive if m.isfile()}

    def test_partition_and_determinism(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            self.build(out)
            core = self.read(out / 'easywrt-core-files.tar.gz')
            addon = self.read(out / 'easywrt-addon-speedtest-files.tar.gz')
            multiap = self.read(out / 'easywrt-multiap-files.tar.gz')
            wifi = self.read(out / 'easywrt-wifi-files.tar.gz')
            adguard = self.read(out / 'easywrt-addon-adguard-files.tar.gz')
            usteer = self.read(out / 'easywrt-addon-usteer-files.tar.gz')
            traffic = self.read(out / 'easywrt-addon-traffic-files.tar.gz')
            latency = self.read(out / 'easywrt-addon-latency-files.tar.gz')
            clientid = self.read(out / 'easywrt-addon-clientid-files.tar.gz')
            chanai = self.read(out / 'easywrt-addon-chanai-files.tar.gz')
            dns_activity = self.read(out / 'easywrt-addon-dns-activity-files.tar.gz')
            history = self.read(out / 'easywrt-addon-history-files.tar.gz')
            analytics = self.read(out / 'easywrt-addon-analytics-files.tar.gz')
            cloud = self.read(out / 'easywrt-addon-cloud-files.tar.gz')
            storage = self.read(out / 'easywrt-addon-storage-files.tar.gz')
            sqm = self.read(out / 'easywrt-addon-sqm-files.tar.gz')
            vpn = self.read(out / 'easywrt-addon-vpn-files.tar.gz')
            multiwan = self.read(out / 'easywrt-addon-multiwan-files.tar.gz')
            notify = self.read(out / 'easywrt-addon-notify-files.tar.gz')
            clientid_expected = CLIENTID_FIXED | {
                p.relative_to(OVERLAY).as_posix()
                for p in (OVERLAY / 'usr/share/ucode/cortex/clientid').glob('*.uc')}
            expected = {p.relative_to(OVERLAY).as_posix() for p in OVERLAY.rglob('*') if p.is_file()}
            self.assertEqual(set(addon), PILOT)
            self.assertEqual(set(multiap), MULTIAP)
            self.assertEqual(set(wifi), WIFI)
            self.assertEqual(set(adguard), ADGUARD)
            self.assertEqual(set(usteer), USTEER)
            self.assertEqual(set(traffic), TRAFFIC)
            self.assertEqual(set(latency), LATENCY)
            self.assertEqual(set(clientid), clientid_expected)
            pack = gzip.decompress(clientid['usr/share/cortex-clientid/oui.gz'][1])
            self.assertEqual([line for line in pack.splitlines() if line.startswith(b'#')],
                             [b'#6', b'#7', b'#9'])
            self.assertEqual(set(chanai), CHANAI)
            self.assertEqual(set(dns_activity), DNS_ACTIVITY)
            self.assertEqual(set(history), HISTORY)
            self.assertEqual(set(analytics), ANALYTICS)
            self.assertEqual(set(cloud), CLOUD)
            self.assertEqual(set(storage), STORAGE)
            self.assertEqual(set(sqm), SQM)
            self.assertEqual(set(notify), NOTIFY)
            self.assertEqual(set(multiwan), MULTIWAN)
            self.assertEqual(set(vpn), VPN)
            all_modules = (addon, multiap, wifi, adguard, usteer, traffic, latency,
                           clientid, chanai, dns_activity, history, analytics, cloud, storage, sqm, vpn, multiwan, notify)
            owned = set().union(*map(set, all_modules))
            self.assertEqual(set(core), expected - owned)
            groups = (core,) + all_modules
            for i, left in enumerate(groups):
                for right in groups[i + 1:]:
                    self.assertFalse(set(left) & set(right))
            self.assertEqual(set().union(*map(set, groups)), expected)
            self.assertIn('usr/share/ucode/cortex/service_ownership.uc', core)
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
                                  b'clientid', b'latency', b'chanai', b'multiwan'):
                        self.assertNotIn(token, data)
                    self.assertIn(b'easywrt-update', data)
                    self.assertIn(b'start_one live', data)
                else:
                    source = (OVERLAY / name).read_bytes()
                    self.assertEqual(data, source, name)
                executable = name.startswith(('etc/uci-defaults/', 'etc/init.d/', 'usr/sbin/', 'usr/libexec/'))
                self.assertEqual(mode, 0o755 if executable else 0o644, name)
            core_menu = json.loads(core['usr/share/luci/menu.d/easywrt.json'][1])
            ap_menu = json.loads(multiap['usr/share/luci/menu.d/easywrt-multiap.json'][1])
            wifi_menu = json.loads(wifi['usr/share/luci/menu.d/easywrt-wifi.json'][1])
            adguard_menu = json.loads(adguard['usr/share/luci/menu.d/easywrt-adguard.json'][1])
            usteer_menu = json.loads(usteer['usr/share/luci/menu.d/easywrt-usteer.json'][1])
            self.assertNotIn('admin/settings/accesspoints', core_menu)
            self.assertNotIn('admin/settings/wifi', core_menu)
            self.assertNotIn('admin/settings/protection', core_menu)
            self.assertNotIn('admin/settings/profiles', core_menu)
            self.assertNotIn('admin/settings/notify', core_menu)
            self.assertEqual(adguard_menu['admin/settings/protection']['action']['path'], 'cortex/set/protection')
            self.assertEqual(adguard_menu['admin/settings/protection']['depends']['acl'],
                             ['luci-app-cortex', 'easywrt-protection'])
            self.assertEqual(usteer_menu['admin/settings/profiles']['action']['path'], 'cortex/set/profiles')
            self.assertEqual(usteer_menu['admin/settings/profiles']['depends']['acl'],
                             ['luci-app-cortex', 'easywrt-profiles'])
            self.assertEqual(ap_menu['admin/settings/accesspoints']['action']['path'], 'cortex/set/accesspoints')
            self.assertEqual(ap_menu['admin/settings/accesspoints']['depends']['acl'],
                             ['luci-app-cortex', 'easywrt-aps'])
            self.assertEqual(wifi_menu['admin/settings/wifi']['action']['path'], 'cortex/set/wifi')
            self.assertEqual(wifi_menu['admin/settings/wifi']['depends']['acl'],
                             ['luci-app-cortex', 'easywrt-wifi'])
            first = {name: (out / name).read_bytes() for name in (
                'easywrt-core-files.tar.gz', 'easywrt-addon-speedtest-files.tar.gz',
                'easywrt-multiap-files.tar.gz', 'easywrt-wifi-files.tar.gz',
                'easywrt-addon-adguard-files.tar.gz', 'easywrt-addon-usteer-files.tar.gz',
                'easywrt-addon-traffic-files.tar.gz', 'easywrt-addon-latency-files.tar.gz',
                'easywrt-addon-clientid-files.tar.gz', 'easywrt-addon-chanai-files.tar.gz',
                'easywrt-addon-dns-activity-files.tar.gz', 'easywrt-addon-history-files.tar.gz',
                'easywrt-addon-analytics-files.tar.gz',
                'easywrt-addon-cloud-files.tar.gz', 'easywrt-addon-storage-files.tar.gz',
                'easywrt-addon-sqm-files.tar.gz', 'easywrt-addon-vpn-files.tar.gz', 'easywrt-addon-multiwan-files.tar.gz', 'easywrt-addon-notify-files.tar.gz')}
            self.build(out)
            for name, data in first.items():
                self.assertEqual((out / name).read_bytes(), data, name)


if __name__ == '__main__':
    unittest.main()
