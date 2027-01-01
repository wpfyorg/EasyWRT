"""Build isolated core and optional pilot packages for the split pilot.

This does not touch dist/easywrt-files.tar.gz or any public package artifact.
It writes payload tarballs and, when local tooling is available, native IPK and
APK packages under dist/pilot/ (or --output).
"""
from argparse import ArgumentParser
from gzip import GzipFile
from io import BytesIO
from pathlib import Path
import base64
import gzip
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'overlay'
EXEC = ('etc/uci-defaults/', 'etc/init.d/', 'usr/sbin/', 'usr/libexec/')
PILOT = frozenset({
    'etc/config/cortex-speedtest',
    'etc/init.d/cortex-speedtest',
    'usr/sbin/cortex-speedtest',
    'usr/share/rpcd/acl.d/cortex-speedtest.json',
    'usr/share/rpcd/ucode/cortex-speedtest.uc',
    'usr/share/ucode/cortex/speedtest.uc',
    'www/luci-static/resources/cortex/speedtest.js',
})
MULTIAP = frozenset({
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
})
WIFI = frozenset({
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
})
ADGUARD = frozenset({
    'usr/libexec/easywrt-adguard-account',
    'usr/libexec/easywrt-dns-probe',
    'usr/share/luci/menu.d/easywrt-adguard.json',
    'usr/share/rpcd/acl.d/easywrt-protection.json',
    'usr/share/rpcd/ucode/easywrt-protection.uc',
    'usr/share/ucode/cortex/adguard_lifecycle.uc',
    'usr/share/ucode/cortex/blocking.uc',
    'usr/share/ucode/cortex/dns_lifecycle.uc',
    'www/luci-static/resources/view/cortex/set/protection.js',
})
USTEER = frozenset({
    'usr/share/luci/menu.d/easywrt-usteer.json',
    'usr/share/rpcd/acl.d/easywrt-profiles.json',
    'usr/share/rpcd/ucode/easywrt-usteer.uc',
    'usr/share/ucode/cortex/usteer_lifecycle.uc',
    'www/luci-static/resources/cortex/profiles.js',
    'www/luci-static/resources/cortex/steering-form.css',
    'www/luci-static/resources/view/cortex/set/profiles.js',
})
TRAFFIC = frozenset({
    'www/luci-static/resources/cortex/nlbw.js',
    'etc/init.d/easywrt-nlbwmon-watchdog',
    'usr/libexec/easywrt-nlbwmon-watchdog',
    'usr/libexec/easywrt-traffic-persist',
    'usr/share/rpcd/acl.d/easywrt-traffic.json',
})
LATENCY = frozenset({
    'etc/config/cortex-latency',
    'etc/init.d/cortex-latency',
    'usr/sbin/cortex-latency',
    'usr/share/rpcd/acl.d/cortex-latency.json',
    'usr/share/rpcd/ucode/cortex-latency.uc',
    'usr/share/ucode/cortex/latency.uc',
    'www/luci-static/resources/cortex/latency.js',
})
CLIENTID_FIXED = frozenset({
    'etc/init.d/cortex-clientid',
    'usr/sbin/cortex-clientid',
    'usr/share/cortex-clientid/oui.gz',
    'usr/share/rpcd/acl.d/cortex-clientid.json',
    'usr/share/rpcd/ucode/cortex-clientid.uc',
})
CLIENTID_DIR = 'usr/share/ucode/cortex/clientid'
CHANAI = frozenset({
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
})
DNS_ACTIVITY = frozenset({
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
})
HISTORY = frozenset({
    'www/luci-static/resources/cortex/history.js',
    'usr/share/rpcd/acl.d/easywrt-history.json',
})
ANALYTICS = frozenset({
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
})
CLOUD = frozenset({
    'etc/init.d/easywrt-cloud',
    'usr/libexec/easywrt-cloud.uc',
    'usr/share/ucode/cortex/cloud.uc',
    'usr/share/ucode/cortex/sync.uc',
    'www/luci-static/resources/cortex/cloud.js',
    'usr/share/rpcd/ucode/easywrt-cloud.uc',
    'usr/share/rpcd/acl.d/easywrt-cloud.json',
})
STORAGE = frozenset({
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
})
SQM = frozenset({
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
})
PARENTAL = frozenset({
    'etc/init.d/easywrt-parental',
    'usr/libexec/easywrt-parental',
    'usr/share/ucode/cortex/parental.uc',
    'usr/share/ucode/cortex/parental_adguard.uc',
    'usr/share/rpcd/ucode/easywrt-parental.uc',
    'usr/share/rpcd/acl.d/easywrt-parental.json',
    'usr/share/luci/menu.d/easywrt-parental.json',
    'www/luci-static/resources/view/cortex/set/parental.js',
})
VPN = frozenset({
    'usr/share/luci/menu.d/easywrt-vpn.json',
    'usr/share/rpcd/acl.d/easywrt-vpn.json',
    'www/luci-static/resources/cortex/wg.js',
    'www/luci-static/resources/view/cortex/set/vpn.js',
})
MULTIWAN = frozenset({
    'etc/config/cortex-multiwan',
    'etc/init.d/cortex-multiwan',
    'usr/sbin/cortex-multiwan',
    'usr/share/rpcd/acl.d/cortex-multiwan.json',
    'usr/share/rpcd/ucode/cortex-multiwan.uc',
    'usr/share/ucode/cortex/multiwan.uc',
    'www/luci-static/resources/cortex/multiwan.js',
})
NOTIFY = frozenset({
    'etc/config/easywrt-notify',
    'etc/init.d/easywrt-notify',
    'usr/sbin/easywrt-notify',
    'usr/share/luci/menu.d/easywrt-notify.json',
    'usr/share/rpcd/acl.d/easywrt-notify.json',
    'usr/share/rpcd/ucode/easywrt-notify.uc',
    'usr/share/ucode/cortex/notify.uc',
    'www/luci-static/resources/view/cortex/set/notify.js',
})
ADMINS = frozenset({
    'etc/config/easywrt-admins',
    'usr/share/luci/menu.d/easywrt-admins.json',
    'usr/share/rpcd/acl.d/easywrt-admins.json',
    'usr/share/rpcd/ucode/easywrt-admins.uc',
    'usr/share/ucode/cortex/admins.uc',
    'www/luci-static/resources/view/cortex/admins.js',
})
CORE_NAME = 'luci-theme-easywrt'
ADDON_NAME = 'easywrt-addon-speedtest'
MULTIAP_NAME = 'easywrt-multiap'
WIFI_NAME = 'easywrt-wifi'
ADGUARD_NAME = 'easywrt-addon-adguard'
USTEER_NAME = 'easywrt-addon-usteer'
TRAFFIC_NAME = 'easywrt-addon-traffic'
LATENCY_NAME = 'easywrt-addon-latency'
CLIENTID_NAME = 'easywrt-addon-clientid'
CHANAI_NAME = 'easywrt-addon-chanai'
DNS_ACTIVITY_NAME = 'easywrt-addon-dns-activity'
HISTORY_NAME = 'easywrt-addon-history'
ANALYTICS_NAME = 'easywrt-addon-analytics'
CLOUD_NAME = 'easywrt-addon-cloud'
STORAGE_NAME = 'easywrt-addon-storage'
SQM_NAME = 'easywrt-addon-sqm'
PARENTAL_NAME = 'easywrt-addon-parental'
VPN_NAME = 'easywrt-addon-vpn'
MULTIWAN_NAME = 'easywrt-addon-multiwan'
NOTIFY_NAME = 'easywrt-addon-notify'
ADMINS_NAME = 'easywrt-addon-admins'
CATALOG_NAME = 'easywrt-pilot-catalog'
DESCRIPTION = ('EasyWRT for LuCI; recognition based on lookout by Rohit Meshram '
               '(https://github.com/TheRohit/lookout)')
ADDON_DESCRIPTION = 'EasyWRT Speed Test add-on'
MULTIAP_DESCRIPTION = 'EasyWRT Multi AP add-on'
WIFI_DESCRIPTION = 'EasyWRT Wi-Fi add-on'
ADGUARD_DESCRIPTION = 'EasyWRT AdGuard Home add-on'
USTEER_DESCRIPTION = 'EasyWRT uSteer add-on'
TRAFFIC_DESCRIPTION = 'EasyWRT Traffic Analytics add-on'
LATENCY_DESCRIPTION = 'EasyWRT Internet Quality add-on'
CLIENTID_DESCRIPTION = 'EasyWRT Client Identification add-on'
CHANAI_DESCRIPTION = 'EasyWRT Channel AI add-on'
DNS_ACTIVITY_DESCRIPTION = 'EasyWRT DNS Activity add-on'
HISTORY_DESCRIPTION = 'EasyWRT Traffic History add-on'
ANALYTICS_DESCRIPTION = 'EasyWRT Network Analytics add-on'
CLOUD_DESCRIPTION = 'EasyWRT Cloudflare History add-on'
STORAGE_DESCRIPTION = 'EasyWRT Log Storage add-on'
SQM_DESCRIPTION = 'EasyWRT Smart Queue add-on'
PARENTAL_DESCRIPTION = 'EasyWRT Parental Controls add-on'
VPN_DESCRIPTION = 'EasyWRT VPN Server add-on'
MULTIWAN_DESCRIPTION = 'EasyWRT WAN Failover add-on'
NOTIFY_DESCRIPTION = 'EasyWRT Notifications add-on'
ADMINS_DESCRIPTION = 'EasyWRT Admins add-on'
CATALOG_DESCRIPTION = 'EasyWRT pilot signed add-on catalog'
APK_DEPENDS = ('luci-base luci-mod-status luci-theme-bootstrap '
               'luci-app-package-manager rpcd-mod-ucode uhttpd-mod-ubus usign')
IPK_DEPENDS = ('luci-base, luci-mod-status, luci-theme-bootstrap, '
               'luci-app-package-manager, rpcd-mod-ucode, uhttpd-mod-ubus, usign')
HOOK = ROOT / 'packaging/pilot/addon-hook.sh'
MULTIAP_HOOK = ROOT / 'packaging/pilot/multiap-hook.sh'
WIFI_HOOK = ROOT / 'packaging/pilot/wifi-hook.sh'
ADGUARD_HOOK = ROOT / 'packaging/pilot/adguard-hook.sh'
USTEER_HOOK = ROOT / 'packaging/pilot/usteer-hook.sh'
TRAFFIC_HOOK = ROOT / 'packaging/pilot/traffic-hook.sh'
LATENCY_HOOK = ROOT / 'packaging/pilot/latency-hook.sh'
CLIENTID_HOOK = ROOT / 'packaging/pilot/clientid-hook.sh'
CHANAI_HOOK = ROOT / 'packaging/pilot/chanai-hook.sh'
DNS_ACTIVITY_HOOK = ROOT / 'packaging/pilot/dns-activity-hook.sh'
HISTORY_HOOK = ROOT / 'packaging/pilot/history-hook.sh'
ANALYTICS_HOOK = ROOT / 'packaging/pilot/analytics-hook.sh'
CLOUD_HOOK = ROOT / 'packaging/pilot/cloud-hook.sh'
STORAGE_HOOK = ROOT / 'packaging/pilot/storage-hook.sh'
SQM_HOOK = ROOT / 'packaging/pilot/sqm-hook.sh'
PARENTAL_HOOK = ROOT / 'packaging/pilot/parental-hook.sh'
VPN_HOOK = ROOT / 'packaging/pilot/vpn-hook.sh'
MULTIWAN_HOOK = ROOT / 'packaging/pilot/multiwan-hook.sh'
NOTIFY_HOOK = ROOT / 'packaging/pilot/notify-hook.sh'
ADMINS_HOOK = ROOT / 'packaging/pilot/admins-hook.sh'
HOOK_LIB = ROOT / 'packaging/pilot/hook-lib.sh'
PILOT_ACTIVATE = ROOT / 'packaging/pilot/activate.sh'
PILOT_PREINSTALL = ROOT / 'packaging/pilot/preinstall.sh'


def mode_for(name):
    return 0o755 if name.startswith(EXEC) else 0o644


def archive(files, output):
    output.parent.mkdir(parents=True, exist_ok=True)
    with GzipFile(str(output), 'wb', mtime=0) as gz, tarfile.open(fileobj=gz, mode='w') as tar:
        for name in sorted(files):
            data = files[name]
            info = tarfile.TarInfo(name)
            info.mode = mode_for(name)
            info.size = len(data)
            tar.addfile(info, BytesIO(data))


def ipk_archive(entries):
    out = BytesIO()
    with tarfile.open(fileobj=out, mode='w', format=tarfile.GNU_FORMAT) as tar:
        parents = {str(p) for name, _, _ in entries for p in Path(name).parents if str(p) != '.'}
        for path in sorted(parents):
            directory = tarfile.TarInfo('./' + path + '/')
            directory.type, directory.mode = tarfile.DIRTYPE, 0o755
            tar.addfile(directory)
        for name, mode, data in entries:
            member = tarfile.TarInfo('./' + name)
            member.mode, member.size = mode, len(data)
            tar.addfile(member, BytesIO(data))
    return gzip.compress(out.getvalue(), mtime=0)


def build_ipk(path, name, version, depends, description, files, scripts):
    control = f'''Package: {name}
Version: {version}
Architecture: all
Depends: {depends}
Section: luci
Maintainer: EasyWRT <53978924+wpfyorg@users.noreply.github.com>
Installed-Size: {sum(len(data) for data in files.values())}
Description: {description}
'''
    entries = [
        ('control', 0o644, control.encode()),
        ('conffiles', 0o644, ''.join('/' + p + '\n' for p in sorted(files)
                                     if p.startswith('etc/config/')).encode()),
        ('postrm', 0o755, scripts['postrm']),
        ('postinst', 0o755, scripts['postinst']),
        ('prerm', 0o755, scripts['prerm']),
    ]
    if 'preinst' in scripts:
        entries.append(('preinst', 0o755, scripts['preinst']))
    meta = ipk_archive(entries)
    data = ipk_archive([(n, mode_for(n), files[n]) for n in sorted(files)])
    path.write_bytes(ipk_archive([
        ('debian-binary', 0o644, b'2.0\n'),
        ('control.tar.gz', 0o644, meta),
        ('data.tar.gz', 0o644, data),
    ]))


def hook_body(hook=HOOK):
    text = hook.read_text()
    if text.startswith('#!'):
        text = text.split('\n', 1)[1]
    if hook == HISTORY_HOOK:
        installer = (ROOT / 'install.sh').read_text()
        writer = installer[installer.index('write_history_hook() ('):installer.index('\nsetup_history() (')]
        text = text.replace('# EASYWRT_EMBED_HISTORY', writer)
    if '# EASYWRT_PILOT_EMBED_LIB' in text:
        lib = HOOK_LIB.read_text()
        if lib.startswith('#!'):
            lib = lib.split('\n', 1)[1]
        text = text.replace('# EASYWRT_PILOT_EMBED_LIB\n', '')
        text = 'EASYWRT_PILOT_HOOK_LIB=1\n' + lib + '\n' + text
    return text


def fixed_hook(action, hook=HOOK):
    return (f'#!/bin/sh\nEASYWRT_PILOT_ACTION={action}\n'
            'export EASYWRT_PILOT_ACTION\n' + hook_body(hook)).encode()


def ipk_hook(default_action, upgrade_action, hook=HOOK):
    return ('#!/bin/sh\n'
            'case "${1:-}" in\n'
            '    upgrade|failed-upgrade|abort-upgrade) action=%s ;;\n'
            '    *) action=%s ;;\n'
            'esac\n'
            'EASYWRT_PILOT_ACTION=$action\n'
            'export EASYWRT_PILOT_ACTION\n' % (upgrade_action, default_action)
            + hook_body(hook)).encode()


def core_preinstall(action, version):
    text = ('#!/bin/sh\n'
            'EASYWRT_PILOT_ACTION=%s\n'
            'EASYWRT_PILOT_VERSION=%s\n'
            'export EASYWRT_PILOT_ACTION EASYWRT_PILOT_VERSION\n' % (action, version)
            + '(\n' + hook_body(PILOT_PREINSTALL) + ')\n')
    if action == 'upgrade':
        deactivate = (ROOT / 'packaging/deactivate.sh').read_text().split('\n', 1)[1]
        text += ('EASYWRT_PACKAGE_UPGRADE=1\nexport EASYWRT_PACKAGE_UPGRADE\n' + deactivate)
    return text.encode()


def core_postinstall(action, version):
    return ('#!/bin/sh\n'
            'EASYWRT_PILOT_ACTION=%s\n'
            'EASYWRT_PILOT_VERSION=%s\n'
            'EASYWRT_PILOT_EVIDENCE=\n'
            'marker="${EASYWRT_ROOT:-}/tmp/.easywrt-pilot-fresh"\n'
            'if [ "$EASYWRT_PILOT_ACTION" = install ] && [ -f "$marker" ]; then\n'
            '    if [ "$(cat "$marker" 2>/dev/null)" = "$EASYWRT_PILOT_VERSION" ]; then\n'
            '        EASYWRT_PILOT_EVIDENCE=fresh\n'
            '    fi\n'
            'fi\n'
            'rm -f "$marker" 2>/dev/null || :\n'
            'export EASYWRT_PILOT_ACTION EASYWRT_PILOT_VERSION EASYWRT_PILOT_EVIDENCE\n'
            % (action, version)
            + hook_body(PILOT_ACTIVATE)).encode()


def ipk_core_preinstall(version):
    return ('#!/bin/sh\n'
            'case "${1:-}" in\n'
            '    upgrade|failed-upgrade|abort-upgrade|reinstall) action=upgrade ;;\n'
            '    *) action=install ;;\n'
            'esac\n'
            'EASYWRT_PILOT_ACTION=$action\n'
            'EASYWRT_PILOT_VERSION=%s\n'
            'export EASYWRT_PILOT_ACTION EASYWRT_PILOT_VERSION\n' % version
            + hook_body(PILOT_PREINSTALL)).encode()


def ipk_core_postinstall(version):
    return ('#!/bin/sh\n'
            'case "${1:-}" in\n'
            '    upgrade|failed-upgrade|abort-upgrade|reinstall) action=upgrade ;;\n'
            '    *) action=install ;;\n'
            'esac\n'
            'EASYWRT_PILOT_ACTION=$action\n'
            'EASYWRT_PILOT_VERSION=%s\n'
            'EASYWRT_PILOT_EVIDENCE=\n'
            'marker="${EASYWRT_ROOT:-}/tmp/.easywrt-pilot-fresh"\n'
            'if [ "$EASYWRT_PILOT_ACTION" = install ] && [ -f "$marker" ]; then\n'
            '    if [ "$(cat "$marker" 2>/dev/null)" = "$EASYWRT_PILOT_VERSION" ]; then\n'
            '        EASYWRT_PILOT_EVIDENCE=fresh\n'
            '    fi\n'
            'fi\n'
            'rm -f "$marker" 2>/dev/null || :\n'
            'export EASYWRT_PILOT_ACTION EASYWRT_PILOT_VERSION EASYWRT_PILOT_EVIDENCE\n'
            % version
            + hook_body(PILOT_ACTIVATE)).encode()


def format_entry(path):
    data = path.read_bytes()
    return {
        'file': path.name,
        'sha256': hashlib.sha256(data).hexdigest(),
        'size': len(data),
        'arch': 'all',
    }


def sign_catalog(catalog, work):
    openssl = shutil.which('openssl')
    if not openssl:
        return None
    work.mkdir(parents=True, exist_ok=True)
    key = work / 'pilot-key.pem'
    message = work / 'catalog.json'
    message.write_bytes(catalog)
    subprocess.run([openssl, 'genpkey', '-algorithm', 'ED25519', '-out', str(key)],
                   check=True, capture_output=True)
    der = subprocess.check_output([openssl, 'pkey', '-in', str(key), '-pubout', '-outform', 'DER'])
    if len(der) < 32:
        raise SystemExit('OpenSSL did not return an Ed25519 public key')
    public = der[-32:]
    key_id = hashlib.sha256(public).digest()[:8]
    signature = subprocess.check_output(
        [openssl, 'pkeyutl', '-sign', '-inkey', str(key), '-rawin', '-in', str(message)])
    if len(signature) != 64:
        raise SystemExit('OpenSSL did not return an Ed25519 signature')
    public_file = ('untrusted comment: EasyWRT pilot add-on signing\n'
                   + base64.b64encode(b'Ed' + key_id + public).decode() + '\n').encode()
    signature_file = ('untrusted comment: signed by key ' + key_id.hex() + '\n'
                      + base64.b64encode(b'Ed' + key_id + signature).decode() + '\n').encode()
    return public_file, signature_file


def resolve_apk():
    explicit = os.environ.get('APK')
    if explicit:
        path = Path(explicit)
        if not path.is_file() or not os.access(path, os.X_OK):
            raise SystemExit(f'APK tool not found or not executable: {explicit}; no pilot packages written')
        return str(path)
    return shutil.which('apk')


def build_apk(apk, path, name, version, depends, description, files, scripts, work):
    files_dir = work / f'{name}-files'
    files_dir.mkdir()
    files = dict(files)
    config_files = sorted(rel for rel in files if rel.startswith('etc/config/'))
    if config_files:
        files[f'etc/apk/protected_paths.d/{name}.list'] = ''.join(
            f'+{rel}\n' for rel in config_files).encode()
    for rel in sorted(files):
        dest = files_dir / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(files[rel])
        os.chmod(dest, mode_for(rel))
    script_dir = work / f'{name}-scripts'
    script_dir.mkdir()
    cmd = [apk, 'mkpkg', '--no-xattrs', '--compression', 'deflate',
           '-F', str(files_dir), '-o', str(path),
           '-I', f'name:{name}', '-I', f'version:{version}', '-I', 'arch:noarch',
           '-I', f'description:{description}', '-I', f'depends:{depends}']
    for kind, content in scripts.items():
        script = script_dir / kind
        script.write_bytes(content)
        os.chmod(script, 0o755)
        cmd += ['-s', f'{kind}:{script}']
    env = os.environ.copy()
    env.setdefault('SOURCE_DATE_EPOCH', '1704067200')
    result = subprocess.run(cmd, env=env, capture_output=True, text=True)
    if result.returncode:
        raise SystemExit(f'APK build failed for {name}: {result.stderr.strip() or result.stdout.strip()}')
    result = subprocess.run([apk, 'verify', '--allow-untrusted', str(path)],
                            env=env, capture_output=True, text=True)
    if result.returncode:
        raise SystemExit(f'APK verification failed for {name}: {result.stderr.strip() or result.stdout.strip()}')
    result = subprocess.run([apk, 'adbdump', str(path)],
                            env=env, capture_output=True, text=True)
    if result.returncode or not result.stdout.strip():
        raise SystemExit(f'APK ownership inspection failed for {name}: '
                         f'{result.stderr.strip() or "empty adbdump output"}')
    for line in result.stdout.splitlines():
        if re.search(r'xattrs:| (user|group): ', line) and not line.endswith(': root'):
            raise SystemExit(f'APK ownership inspection failed for {name}: unsafe entry: {line.strip()}')


def pilot_services(raw):
    text = raw.decode()
    replacements = (
        ('            start_one speedtest socket\n', ''),
        ('for name in live clientid latency speedtest chanai; do',
         'for name in live; do'),
        ("        if [ -f /etc/crontabs/root ] && grep -q '# cortex-speedtest$' /etc/crontabs/root; then\n"
         "            ucode -e 'import { crontab_update } from \"cortex.common\"; crontab_update(null, \"# cortex-speedtest\");' || :\n"
         "        fi\n", ''),
        ("        if [ -x /etc/init.d/easywrt-cloud ]; then\n"
         "            /etc/init.d/easywrt-cloud enable\n"
         "            if [ -s /etc/easywrt-cloud/config.json ]; then\n"
         "                /etc/init.d/easywrt-cloud restart 2>/dev/null || echo 'EasyWRT: cloud sync not started' >&2\n"
         "            fi\n"
         "        fi\n", ''),
        ("        if [ -x /etc/init.d/easywrt-activity ]; then\n"
         "            /etc/init.d/easywrt-activity enable\n"
         "            /etc/init.d/easywrt-activity restart || echo 'EasyWRT: DNS activity not started' >&2\n"
         "        fi\n", ''),
        ("        if [ -x /etc/init.d/easywrt-aps ]; then\n"
         "            /etc/init.d/easywrt-aps enable\n"
         "            /etc/init.d/easywrt-aps restart || echo 'EasyWRT: AP polling not started' >&2\n"
         "        fi\n", ''),
        ("        if [ -x /etc/init.d/easywrt-nlbwmon-watchdog ]; then\n"
         "            /etc/init.d/easywrt-nlbwmon-watchdog enable\n"
         "            /etc/init.d/easywrt-nlbwmon-watchdog restart || echo 'EasyWRT: nlbwmon watchdog not started' >&2\n"
         "        fi\n", ''),
        ("        start_one clientid socket uloop rtnl digest\n", ''),
        ("        if command -v curl >/dev/null; then\n"
         "            start_one latency socket\n"
         "            start_one speedtest socket\n"
         "        fi\n", ''),
        ("        start_one chanai uloop nl80211\n", ''),
        ("        if [ -x /etc/init.d/easywrt-cloud ]; then\n"
         "            /etc/init.d/easywrt-cloud stop || :\n"
         "            /etc/init.d/easywrt-cloud disable || :\n"
         "        fi\n", ''),
        ("        if [ -x /etc/init.d/easywrt-activity ]; then\n"
         "            /etc/init.d/easywrt-activity stop || :\n"
         "            /etc/init.d/easywrt-activity disable || :\n"
         "        fi\n", ''),
        ("        if [ -x /etc/init.d/easywrt-aps ]; then\n"
         "            /etc/init.d/easywrt-aps stop || :\n"
         "            /etc/init.d/easywrt-aps disable || :\n"
         "        fi\n", ''),
        ("        if [ -x /etc/init.d/easywrt-nlbwmon-watchdog ]; then\n"
         "            /etc/init.d/easywrt-nlbwmon-watchdog stop || :\n"
         "            /etc/init.d/easywrt-nlbwmon-watchdog disable || :\n"
         "        fi\n", ''),
    )
    for old, new in replacements:
        if old in text:
            text = text.replace(old, new)
    for token in ('speedtest', 'easywrt-aps', 'easywrt-cloud', 'easywrt-activity',
                  'easywrt-nlbwmon-watchdog', 'clientid', 'latency', 'chanai', 'multiwan'):
        if token in text:
            raise SystemExit(f'pilot core service helper still references {token}')
    for token in ('easywrt-update', 'start_one live', 'start_one block'):
        if token not in text:
            raise SystemExit(f'pilot core service helper lost core service {token}')
    return text.encode()


def main():
    parser = ArgumentParser()
    parser.add_argument('--output', type=Path, default=ROOT / 'dist/pilot')
    output = parser.parse_args().output
    resolved = output.resolve()
    for forbidden in (ROOT.resolve(), (ROOT / 'dist').resolve(), (ROOT / 'packages').resolve()):
        if resolved == forbidden:
            raise SystemExit(f'Refusing to write pilot outputs to {output}; use dist/pilot or a separate directory')

    files = {}
    for file in sorted(SOURCE.rglob('*')):
        name = file.relative_to(SOURCE).as_posix()
        if file.is_symlink() or any(part.startswith('.') for part in Path(name).parts):
            raise SystemExit(f'Unexpected file: {name}')
        if file.is_file():
            files[name] = file.read_bytes()
    clientid_glob = sorted(name for name in files
                           if name.startswith(CLIENTID_DIR + '/') and name.endswith('.uc'))
    fixed_optional = (PILOT | MULTIAP | WIFI | ADGUARD | USTEER | TRAFFIC | LATENCY |
                      CLIENTID_FIXED | CHANAI | DNS_ACTIVITY | HISTORY | ANALYTICS |
                      CLOUD | STORAGE | SQM | PARENTAL | VPN | MULTIWAN | NOTIFY | ADMINS)
    missing = sorted(fixed_optional - files.keys())
    if not clientid_glob:
        missing.append(CLIENTID_DIR + '/*.uc')
    if missing:
        raise SystemExit(f'Missing pilot files: {", ".join(missing)}')
    CLIENTID = CLIENTID_FIXED | frozenset(clientid_glob)
    optional = fixed_optional | CLIENTID
    core = {name: data for name, data in files.items() if name not in optional}
    addon = {name: files[name] for name in PILOT}
    multiap = {name: files[name] for name in MULTIAP}
    wifi = {name: files[name] for name in WIFI}
    adguard = {name: files[name] for name in ADGUARD}
    usteer = {name: files[name] for name in USTEER}
    new_modules = [
        ('traffic', TRAFFIC_NAME, {name: files[name] for name in TRAFFIC},
         (CORE_NAME,), TRAFFIC_DESCRIPTION, TRAFFIC_HOOK),
        ('latency', LATENCY_NAME, {name: files[name] for name in LATENCY},
         (CORE_NAME,), LATENCY_DESCRIPTION, LATENCY_HOOK),
        ('clientid', CLIENTID_NAME, {name: files[name] for name in CLIENTID},
         (CORE_NAME,), CLIENTID_DESCRIPTION, CLIENTID_HOOK),
        ('chanai', CHANAI_NAME, {name: files[name] for name in CHANAI},
         (CORE_NAME, WIFI_NAME), CHANAI_DESCRIPTION, CHANAI_HOOK),
        ('dns-activity', DNS_ACTIVITY_NAME, {name: files[name] for name in DNS_ACTIVITY},
         (CORE_NAME,), DNS_ACTIVITY_DESCRIPTION, DNS_ACTIVITY_HOOK),
        ('history', HISTORY_NAME, {name: files[name] for name in HISTORY},
         (CORE_NAME,), HISTORY_DESCRIPTION, HISTORY_HOOK),
        ('analytics', ANALYTICS_NAME, {name: files[name] for name in ANALYTICS},
         (CORE_NAME,), ANALYTICS_DESCRIPTION, ANALYTICS_HOOK),
        ('cloud', CLOUD_NAME, {name: files[name] for name in CLOUD},
         (CORE_NAME, STORAGE_NAME), CLOUD_DESCRIPTION, CLOUD_HOOK),
        ('storage', STORAGE_NAME, {name: files[name] for name in STORAGE},
         (CORE_NAME,), STORAGE_DESCRIPTION, STORAGE_HOOK),
        ('sqm', SQM_NAME, {name: files[name] for name in SQM},
         (CORE_NAME,), SQM_DESCRIPTION, SQM_HOOK),
        ('parental', PARENTAL_NAME, {name: files[name] for name in PARENTAL},
         (CORE_NAME,), PARENTAL_DESCRIPTION, PARENTAL_HOOK),
        ('vpn', VPN_NAME, {name: files[name] for name in VPN},
         (CORE_NAME,), VPN_DESCRIPTION, VPN_HOOK),
        ('multiwan', MULTIWAN_NAME, {name: files[name] for name in MULTIWAN},
         (CORE_NAME,), MULTIWAN_DESCRIPTION, MULTIWAN_HOOK),
        ('notify', NOTIFY_NAME, {name: files[name] for name in NOTIFY},
         (CORE_NAME,), NOTIFY_DESCRIPTION, NOTIFY_HOOK),
        ('admins', ADMINS_NAME, {name: files[name] for name in ADMINS},
         (CORE_NAME,), ADMINS_DESCRIPTION, ADMINS_HOOK),
    ]
    core['usr/libexec/easywrt-services'] = pilot_services(core['usr/libexec/easywrt-services'])

    apk = resolve_apk()
    version = subprocess.check_output(['sh', ROOT / 'install.sh', '--version'], text=True).strip()
    if not re.fullmatch(r'[0-9][0-9A-Za-z.+~-]*', version):
        raise SystemExit(f'Invalid pilot version: {version}')

    core_ipk_scripts = {
        'preinst': ipk_core_preinstall(version),
        'postinst': ipk_core_postinstall(version),
        'prerm': (ROOT / 'packaging/deactivate.sh').read_bytes(),
        'postrm': (ROOT / 'packaging/removed.sh').read_bytes(),
    }
    for kind, data in core_ipk_scripts.items():
        lowered = data.lower()
        # The pre-install hook only checks /etc/easywrt-aps as existing AP trust state.
        if b'speedtest' in lowered or (kind != 'preinst' and b'easywrt-aps' in lowered):
            raise SystemExit(f'Core {kind} script references an add-on; keep pilot lifecycles isolated')
    addon_ipk_scripts = {
        'postinst': ipk_hook('install', 'upgrade'),
        'prerm': ipk_hook('remove', 'pre-upgrade'),
        'postrm': ipk_hook('post-remove', 'pre-upgrade'),
    }
    multiap_ipk_scripts = {
        'preinst': ipk_hook('pre-install', 'pre-upgrade', MULTIAP_HOOK),
        'postinst': ipk_hook('install', 'upgrade', MULTIAP_HOOK),
        'prerm': ipk_hook('remove', 'pre-upgrade', MULTIAP_HOOK),
        'postrm': ipk_hook('post-remove', 'pre-upgrade', MULTIAP_HOOK),
    }
    wifi_ipk_scripts = {
        'postinst': ipk_hook('install', 'upgrade', WIFI_HOOK),
        'prerm': ipk_hook('remove', 'pre-upgrade', WIFI_HOOK),
        'postrm': ipk_hook('post-remove', 'pre-upgrade', WIFI_HOOK),
    }
    adguard_ipk_scripts = {
        'postinst': ipk_hook('install', 'upgrade', ADGUARD_HOOK),
        'prerm': ipk_hook('remove', 'pre-upgrade', ADGUARD_HOOK),
        'postrm': ipk_hook('post-remove', 'pre-upgrade', ADGUARD_HOOK),
    }
    usteer_ipk_scripts = {
        'postinst': ipk_hook('install', 'upgrade', USTEER_HOOK),
        'prerm': ipk_hook('remove', 'pre-upgrade', USTEER_HOOK),
        'postrm': ipk_hook('post-remove', 'pre-upgrade', USTEER_HOOK),
    }
    core_apk_scripts = {
        'pre-install': core_preinstall('install', version),
        'post-install': core_postinstall('install', version),
        'pre-upgrade': core_preinstall('upgrade', version),
        'post-upgrade': core_postinstall('upgrade', version),
        'pre-deinstall': core_ipk_scripts['prerm'],
        'post-deinstall': core_ipk_scripts['postrm'],
    }
    addon_apk_scripts = {
        'post-install': fixed_hook('install'),
        'post-upgrade': fixed_hook('upgrade'),
        'pre-deinstall': fixed_hook('remove'),
        'post-deinstall': fixed_hook('post-remove'),
    }
    multiap_apk_scripts = {
        'pre-install': fixed_hook('pre-install', MULTIAP_HOOK),
        'post-install': fixed_hook('install', MULTIAP_HOOK),
        'pre-upgrade': fixed_hook('pre-upgrade', MULTIAP_HOOK),
        'post-upgrade': fixed_hook('upgrade', MULTIAP_HOOK),
        'pre-deinstall': fixed_hook('remove', MULTIAP_HOOK),
        'post-deinstall': fixed_hook('post-remove', MULTIAP_HOOK),
    }
    wifi_apk_scripts = {
        'post-install': fixed_hook('install', WIFI_HOOK),
        'post-upgrade': fixed_hook('upgrade', WIFI_HOOK),
        'pre-deinstall': fixed_hook('remove', WIFI_HOOK),
        'post-deinstall': fixed_hook('post-remove', WIFI_HOOK),
    }
    adguard_apk_scripts = {
        'post-install': fixed_hook('install', ADGUARD_HOOK),
        'post-upgrade': fixed_hook('upgrade', ADGUARD_HOOK),
        'pre-deinstall': fixed_hook('remove', ADGUARD_HOOK),
        'post-deinstall': fixed_hook('post-remove', ADGUARD_HOOK),
    }
    usteer_apk_scripts = {
        'post-install': fixed_hook('install', USTEER_HOOK),
        'post-upgrade': fixed_hook('upgrade', USTEER_HOOK),
        'pre-deinstall': fixed_hook('remove', USTEER_HOOK),
        'post-deinstall': fixed_hook('post-remove', USTEER_HOOK),
    }

    with tempfile.TemporaryDirectory() as tmp:
        staging = Path(tmp)
        archive(core, staging / 'easywrt-core-files.tar.gz')
        archive(addon, staging / 'easywrt-addon-speedtest-files.tar.gz')
        archive(multiap, staging / 'easywrt-multiap-files.tar.gz')
        archive(wifi, staging / 'easywrt-wifi-files.tar.gz')
        archive(adguard, staging / 'easywrt-addon-adguard-files.tar.gz')
        archive(usteer, staging / 'easywrt-addon-usteer-files.tar.gz')
        for key, pkg, payload, deps, desc, hook in new_modules:
            archive(payload, staging / f'{pkg}-files.tar.gz')
        core_ipk = staging / f'{CORE_NAME}_{version}_all.ipk'
        addon_ipk = staging / f'{ADDON_NAME}_{version}_all.ipk'
        multiap_ipk = staging / f'{MULTIAP_NAME}_{version}_all.ipk'
        wifi_ipk = staging / f'{WIFI_NAME}_{version}_all.ipk'
        adguard_ipk = staging / f'{ADGUARD_NAME}_{version}_all.ipk'
        usteer_ipk = staging / f'{USTEER_NAME}_{version}_all.ipk'
        build_ipk(core_ipk, CORE_NAME, version,
                  IPK_DEPENDS, DESCRIPTION, core, core_ipk_scripts)
        build_ipk(addon_ipk, ADDON_NAME, version,
                  CORE_NAME, ADDON_DESCRIPTION, addon, addon_ipk_scripts)
        build_ipk(multiap_ipk, MULTIAP_NAME, version,
                  CORE_NAME + ', ' + WIFI_NAME, MULTIAP_DESCRIPTION, multiap, multiap_ipk_scripts)
        build_ipk(wifi_ipk, WIFI_NAME, version,
                  CORE_NAME, WIFI_DESCRIPTION, wifi, wifi_ipk_scripts)
        build_ipk(adguard_ipk, ADGUARD_NAME, version,
                  CORE_NAME, ADGUARD_DESCRIPTION, adguard, adguard_ipk_scripts)
        build_ipk(usteer_ipk, USTEER_NAME, version,
                  CORE_NAME + ', ' + WIFI_NAME, USTEER_DESCRIPTION, usteer, usteer_ipk_scripts)
        new_ipk_paths = {}
        for key, pkg, payload, deps, desc, hook in new_modules:
            ipk_path = staging / f'{pkg}_{version}_all.ipk'
            build_ipk(ipk_path, pkg, version, ', '.join(deps), desc, payload, {
                'postinst': ipk_hook('install', 'upgrade', hook),
                'prerm': ipk_hook('remove', 'pre-upgrade', hook),
                'postrm': ipk_hook('post-remove', 'pre-upgrade', hook),
            })
            new_ipk_paths[key] = ipk_path
        new_apk_paths = {}
        if apk:
            work = staging / 'apk-work'
            work.mkdir()
            core_apk = staging / f'{CORE_NAME}-{version}.apk'
            addon_apk = staging / f'{ADDON_NAME}-{version}.apk'
            multiap_apk = staging / f'{MULTIAP_NAME}-{version}.apk'
            wifi_apk = staging / f'{WIFI_NAME}-{version}.apk'
            adguard_apk = staging / f'{ADGUARD_NAME}-{version}.apk'
            usteer_apk = staging / f'{USTEER_NAME}-{version}.apk'
            build_apk(apk, core_apk, CORE_NAME, version,
                      APK_DEPENDS, DESCRIPTION, core, core_apk_scripts, work)
            build_apk(apk, addon_apk, ADDON_NAME, version,
                      CORE_NAME, ADDON_DESCRIPTION, addon, addon_apk_scripts, work)
            build_apk(apk, multiap_apk, MULTIAP_NAME, version,
                      CORE_NAME + ' ' + WIFI_NAME, MULTIAP_DESCRIPTION, multiap, multiap_apk_scripts, work)
            build_apk(apk, wifi_apk, WIFI_NAME, version,
                      CORE_NAME, WIFI_DESCRIPTION, wifi, wifi_apk_scripts, work)
            build_apk(apk, adguard_apk, ADGUARD_NAME, version,
                      CORE_NAME, ADGUARD_DESCRIPTION, adguard, adguard_apk_scripts, work)
            build_apk(apk, usteer_apk, USTEER_NAME, version,
                      CORE_NAME + ' ' + WIFI_NAME, USTEER_DESCRIPTION, usteer, usteer_apk_scripts, work)
            for key, pkg, payload, deps, desc, hook in new_modules:
                apk_path = staging / f'{pkg}-{version}.apk'
                build_apk(apk, apk_path, pkg, version, ' '.join(deps), desc, payload, {
                    'post-install': fixed_hook('install', hook),
                    'post-upgrade': fixed_hook('upgrade', hook),
                    'pre-deinstall': fixed_hook('remove', hook),
                    'post-deinstall': fixed_hook('post-remove', hook),
                }, work)
                new_apk_paths[key] = apk_path
        else:
            core_apk = addon_apk = multiap_apk = wifi_apk = adguard_apk = usteer_apk = None
            print('APK packages skipped: local apk tool not found '
                  '(set APK=/path/to/apk or install apk-tools 3)', file=sys.stderr)

        catalog_entries = [
            ('speedtest', ADDON_NAME, [ CORE_NAME ], addon_ipk, addon_apk),
            ('adguard', ADGUARD_NAME, [ CORE_NAME ], adguard_ipk, adguard_apk),
            ('usteer', USTEER_NAME, [ CORE_NAME, WIFI_NAME ], usteer_ipk, usteer_apk),
            ('wifi', WIFI_NAME, [ CORE_NAME ], wifi_ipk, wifi_apk),
            ('multiap', MULTIAP_NAME, [ CORE_NAME, WIFI_NAME ], multiap_ipk, multiap_apk),
        ]
        for key, pkg, payload, deps, desc, hook in new_modules:
            catalog_entries.append((key, pkg, list(deps), new_ipk_paths[key],
                                    new_apk_paths.get(key)))
        catalog = {
            'schema': 1,
            'core': version,
            'packages': {},
            'recovery': { 'package': CORE_NAME },
        }
        for key, pkg, depends, ipk_path, apk_path in catalog_entries:
            entry = {
                'package': pkg,
                'version': version,
                'depends': depends,
                'ipk': format_entry(ipk_path),
            }
            if apk:
                entry['apk'] = format_entry(apk_path)
            catalog['packages'][key] = entry
        catalog['recovery']['ipk'] = format_entry(core_ipk)
        if apk:
            catalog['recovery']['apk'] = format_entry(core_apk)
        catalog_bytes = (json.dumps(catalog, indent=2, sort_keys=True) + '\n').encode()
        signed = sign_catalog(catalog_bytes, staging / 'catalog-sign')
        if signed:
            public_key, signature = signed
            catalog_files = {
                'etc/easywrt/addons-catalog.json': catalog_bytes,
                'etc/easywrt/addons-catalog.json.sig': signature,
                'etc/easywrt/addons.pub': public_key,
                f'etc/easywrt/addons/{core_ipk.name}': core_ipk.read_bytes(),
                f'etc/easywrt/addons/{addon_ipk.name}': addon_ipk.read_bytes(),
                f'etc/easywrt/addons/{adguard_ipk.name}': adguard_ipk.read_bytes(),
                f'etc/easywrt/addons/{usteer_ipk.name}': usteer_ipk.read_bytes(),
                f'etc/easywrt/addons/{wifi_ipk.name}': wifi_ipk.read_bytes(),
                f'etc/easywrt/addons/{multiap_ipk.name}': multiap_ipk.read_bytes(),
            }
            for key, pkg, payload, deps, desc, hook in new_modules:
                ipk_path = new_ipk_paths[key]
                catalog_files[f'etc/easywrt/addons/{ipk_path.name}'] = ipk_path.read_bytes()
            if apk:
                catalog_files[f'etc/easywrt/addons/{core_apk.name}'] = core_apk.read_bytes()
                catalog_files[f'etc/easywrt/addons/{addon_apk.name}'] = addon_apk.read_bytes()
                catalog_files[f'etc/easywrt/addons/{adguard_apk.name}'] = adguard_apk.read_bytes()
                catalog_files[f'etc/easywrt/addons/{usteer_apk.name}'] = usteer_apk.read_bytes()
                catalog_files[f'etc/easywrt/addons/{wifi_apk.name}'] = wifi_apk.read_bytes()
                catalog_files[f'etc/easywrt/addons/{multiap_apk.name}'] = multiap_apk.read_bytes()
                for key, pkg, payload, deps, desc, hook in new_modules:
                    apk_path = new_apk_paths[key]
                    catalog_files[f'etc/easywrt/addons/{apk_path.name}'] = apk_path.read_bytes()
            noop = b'#!/bin/sh\nexit 0\n'
            catalog_ipk_scripts = { 'postinst': noop, 'prerm': noop, 'postrm': noop }
            catalog_apk_scripts = {
                'post-install': noop, 'post-upgrade': noop,
                'pre-deinstall': noop, 'post-deinstall': noop,
            }
            archive(catalog_files, staging / 'easywrt-pilot-catalog-files.tar.gz')
            build_ipk(staging / f'{CATALOG_NAME}_{version}_all.ipk', CATALOG_NAME, version,
                      CORE_NAME, CATALOG_DESCRIPTION, catalog_files, catalog_ipk_scripts)
            if apk:
                build_apk(apk, staging / f'{CATALOG_NAME}-{version}.apk', CATALOG_NAME, version,
                          CORE_NAME, CATALOG_DESCRIPTION, catalog_files, catalog_apk_scripts,
                          staging / 'apk-work')
        else:
            print('Pilot catalog package skipped: openssl not found', file=sys.stderr)

        output.mkdir(parents=True, exist_ok=True)
        for staged in sorted(staging.iterdir()):
            if staged.is_dir():
                continue
            dest = output / staged.name
            shutil.move(str(staged), str(dest))
            print(dest)


if __name__ == '__main__':
    main()
