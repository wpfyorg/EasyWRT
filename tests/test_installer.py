"""Run the installer's actual feed/registration logic against stubbed router tools."""
from pathlib import Path
import subprocess
import unittest
import hashlib

ROOT = Path(__file__).resolve().parents[1]
SOURCE = (ROOT / 'install.sh').read_text().removesuffix('install_easywrt\n')
STUBS = '''
installed() { [ "$present" = yes ]; }
bootstrap_files() { [ "$complete" = yes ]; }
uci() {
    case "$*" in
        '-q get luci.themes.Bootstrap') echo "$registered" ;;
        '-q get luci.themes') echo internal ;;
        *) echo "uci $*" ;;
    esac
}
feed() {
    echo "$pm $*"
    if [ "$1" = update ]; then [ "$online" = yes ]; return; fi
    present=yes
    complete=yes
}
apk() { feed "$@"; }
opkg() { feed "$@"; }
ensure_bootstrap
'''

CORE_PACKAGES = (
    'ucode-mod-uloop ucode-mod-socket ucode-mod-rtnl ucode-mod-digest '
    'ucode-mod-nl80211 curl ca-bundle'
)
ADGUARD_PACKAGES = 'adguardhome python3-light python3-bcrypt coreutils-stat'


class Release(unittest.TestCase):
    def test_version_matches_package_pins(self):
        version = subprocess.check_output(['sh', ROOT / 'install.sh', '--version'], text=True).strip()
        pins = {name: digest for digest, name in (line.split() for line in (ROOT / 'packages/SHA256SUMS').read_text().splitlines())}
        for name in (f'easywrt-{version}-apk.tar.gz', f'easywrt-{version}-ipk.tar.gz',
                     'luci-theme-easywrt-1.1.0-r19.apk', 'luci-theme-easywrt_1.1.0-r19_all.ipk'):
            self.assertEqual(hashlib.sha256((ROOT / 'packages' / name).read_bytes()).hexdigest(), pins[name])
            self.assertIn('digest=' + pins[name], SOURCE)


class Bootstrap(unittest.TestCase):
    def check_feed(self, pm, present='yes', complete='yes', registered='/luci-static/bootstrap', online='yes'):
        setup = f'pm={pm}; present={present}; complete={complete}; registered={registered}; online={online}\n'
        return subprocess.run(['sh'], input=SOURCE + setup + STUBS, capture_output=True, text=True)

    def test_optional_packages(self):
        source = SOURCE.replace('/usr/libexec/easywrt-services start', 'echo services-start').replace('/etc/init.d/rpcd reload', 'echo rpcd-reload')
        for pm, verb in [('apk', 'add'), ('opkg', 'install')]:
            stubs = f'''
pm={pm}
installed() {{ return 1; }}
{pm}() {{ echo "$*"; case "$*" in *nlbwmon*) return 1;; esac; }}
ubus() {{ return 1; }}
extras
'''
            result = subprocess.run(['sh'], input=source + 'EASYWRT_FULL=0\n' + stubs, text=True, capture_output=True)
            self.assertEqual((result.returncode, result.stdout), (0, ''))
            result = subprocess.run(['sh'], input=source + 'EASYWRT_FULL=1\n' + stubs, text=True, capture_output=True)
            self.assertEqual(result.returncode, 0)
            self.assertIn(f'{verb} ucode-mod-uloop', result.stdout)
            self.assertIn('optional group unavailable: nlbwmon', result.stderr)
            self.assertIn('services-start\nrpcd-reload\n', result.stdout)
            self.assertIn('EasyWRT: Recovery:', result.stdout)

    def test_fallback(self):
        for pm, add, repair in [('apk', 'add', 'fix --reinstall'), ('opkg', 'install', '--force-reinstall install')]:
            with self.subTest(pm=pm):
                result = self.check_feed(pm)
                self.assertEqual((result.returncode, result.stdout), (0, ''))
                result = self.check_feed(pm, registered='')
                self.assertEqual(result.stdout, 'uci set luci.themes.Bootstrap=/luci-static/bootstrap\nuci commit luci\n')
                result = self.check_feed(pm, present='no', complete='no')
                self.assertEqual(result.returncode, 0)
                self.assertIn(f'{pm} update\n{pm} {add} luci-theme-bootstrap', result.stdout)
                result = self.check_feed(pm, complete='no')
                self.assertIn(f'{pm} {repair} luci-theme-bootstrap', result.stdout)
                result = self.check_feed(pm, present='no', online='no')
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('uci set', result.stdout)


class CoreProvisioning(unittest.TestCase):
    def run_script(self, body, pm='apk', present='', online='yes', fail='', ubus_json='', rpcd_fail=''):
        source = SOURCE.replace('/usr/libexec/easywrt-services start', 'echo services-start')
        source = source.replace('[ -x /etc/init.d/rpcd ] && /etc/init.d/rpcd reload', 'rpcd_reload')
        source = source.replace('    /etc/init.d/rpcd reload\n', '    rpcd_reload\n')
        source = source.replace('rm -f /tmp/luci-indexcache* /tmp/luci-modulecache/* 2>/dev/null || :', 'echo cache-clear')
        setup = (f"pm={pm}\npresent=' {present} '\nonline={online}\n"
                 f"fail=' {fail} '\nubus_json='{ubus_json}'\nrpcd_fail='{rpcd_fail}'\n")
        stubs = r'''
installed() { case "$present" in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
record_install() {
    echo "$pm $*"
    if [ "$1" = update ]; then [ "$online" = yes ]; return; fi
    if [ "$1" = install ] || [ "$1" = add ]; then
        shift
        for pkg in "$@"; do
            case "$fail" in *" $pkg "*) return 1 ;; esac
            present="$present $pkg "
        done
        return 0
    fi
    return 0
}
apk() { record_install "$@"; }
opkg() { record_install "$@"; }
rpcd_reload() { echo rpcd-reload; return "${rpcd_fail:-0}"; }
ubus() {
    if [ "$*" = 'call easywrt dependencies' ] && [ -n "$ubus_json" ]; then
        printf '%s\n' "$ubus_json"
        return 0
    fi
    return 1
}
'''
        return subprocess.run(['sh'], input=source + setup + stubs + body,
                              capture_output=True, text=True)

    def test_present_core_deps_skip_feed_refresh_and_install(self):
        for pm in ('apk', 'opkg'):
            with self.subTest(pm=pm):
                result = self.run_script('ensure_core_deps', pm=pm, present=CORE_PACKAGES)
                self.assertEqual((result.returncode, result.stdout, result.stderr), (0, '', ''))

    def test_only_missing_core_deps_installed(self):
        for pm, verb in (('apk', 'add'), ('opkg', 'install')):
            with self.subTest(pm=pm):
                result = self.run_script('ensure_core_deps', pm=pm,
                                         present='ucode-mod-uloop curl ca-bundle')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.count(f'{pm} update'), 1)
                for pkg in ('ucode-mod-socket', 'ucode-mod-rtnl', 'ucode-mod-digest', 'ucode-mod-nl80211'):
                    self.assertIn(f'{pm} {verb} {pkg}', result.stdout)
                for pkg in ('ucode-mod-uloop', 'curl', 'ca-bundle'):
                    self.assertNotIn(f'{pm} {verb} {pkg}', result.stdout)
                self.assertIn('cache-clear\nrpcd-reload', result.stdout)
                self.assertIn('Reloaded rpcd', result.stdout)
                self.assertNotIn('Run /etc/init.d/rpcd reload', result.stdout)
                self.assertNotIn('network restart', result.stdout)
                self.assertNotIn('wifi reload', result.stdout)

    def test_rpcd_reload_failure_continues_with_manual_instruction(self):
        for pm in ('apk', 'opkg'):
            with self.subTest(pm=pm):
                result = self.run_script('ensure_core_deps', pm=pm,
                                         present='ucode-mod-uloop curl ca-bundle', rpcd_fail='1')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('cache-clear\nrpcd-reload', result.stdout)
                self.assertIn('Run /etc/init.d/rpcd reload or restart the router, then refresh', result.stdout)
                self.assertNotIn('Reloaded rpcd', result.stdout)
                self.assertNotIn('network restart', result.stdout)
                self.assertNotIn('wifi reload', result.stdout)

    def test_curl_only_install_does_not_reload_rpcd(self):
        result = self.run_script('ensure_core_deps', pm='apk',
                                 present='ucode-mod-uloop ucode-mod-socket ucode-mod-rtnl ucode-mod-digest ucode-mod-nl80211 ca-bundle')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('apk add curl', result.stdout)
        self.assertNotIn('cache-clear', result.stdout)
        self.assertNotIn('rpcd-reload', result.stdout)

    def test_feed_refresh_failure_continues_and_reports_features(self):
        for pm in ('apk', 'opkg'):
            with self.subTest(pm=pm):
                result = self.run_script('ensure_core_deps\nfeature_summary', pm=pm, online='no')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotIn(f'{pm} add', result.stdout)
                self.assertNotIn(f'{pm} install', result.stdout)
                self.assertIn('Could not refresh', result.stderr)
                self.assertIn('ucode-mod-uloop', result.stderr)
                self.assertIn('Unavailable Live traffic stream: missing ucode-mod-uloop', result.stdout)
                self.assertIn('Unavailable Activity and Data Usage: missing nlbwmon luci-app-nlbwmon', result.stdout)
                self.assertIn('Unavailable Historical throughput: missing luci-app-statistics rrdtool1 collectd-mod-interface collectd-mod-rrdtool', result.stdout)
                self.assertIn('Unavailable AdGuard Home connection: missing adguardhome ucode-mod-socket curl', result.stdout)
                self.assertIn('Unavailable AdGuard Home router sign-in: missing python3-light python3-bcrypt coreutils-stat', result.stdout)
                self.assertIn('EASYWRT_FULL=1', result.stdout)
                self.assertIn('Settings > Management', result.stdout)

    def test_partial_core_package_failure_reports_exact_missing_name(self):
        present = (CORE_PACKAGES.replace('ucode-mod-socket ', '') + ' ' + ADGUARD_PACKAGES)
        result = self.run_script('ensure_core_deps\nfeature_summary', pm='apk',
                                 present=present, fail='ucode-mod-socket')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Core runtime package unavailable: ucode-mod-socket', result.stderr)
        self.assertIn('Unavailable Client identification: missing ucode-mod-socket', result.stdout)
        self.assertIn('Unavailable AdGuard Home connection: missing ucode-mod-socket', result.stdout)

    def test_ubus_dependency_report_parsed(self):
        present = CORE_PACKAGES + ' ' + ADGUARD_PACKAGES
        report = ('{"missing":{"live":[],"clients":[],"activity":["nlbwmon","luci-app-nlbwmon"],'
                  '"history":["rrdtool1"],"measurements":[],"channels":[]}}')
        result = self.run_script('feature_summary', pm='apk', present=present, ubus_json=report)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Unavailable Activity and Data Usage: missing nlbwmon luci-app-nlbwmon', result.stdout)
        self.assertIn('Unavailable Historical throughput: missing rrdtool1', result.stdout)
        self.assertNotIn('Live traffic stream', result.stdout)
        self.assertNotIn('AdGuard Home connection', result.stdout)
        self.assertIn('EasyWRT: Recovery:', result.stdout)

    def test_unavailable_ubus_falls_back_to_known_packages(self):
        present = CORE_PACKAGES + ' ' + ADGUARD_PACKAGES
        result = self.run_script('feature_summary', pm='opkg', present=present, ubus_json='not json')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Unavailable Activity and Data Usage: missing nlbwmon luci-app-nlbwmon', result.stdout)
        self.assertIn('Unavailable Historical throughput: missing luci-app-statistics rrdtool1 collectd-mod-interface collectd-mod-rrdtool', result.stdout)
        self.assertNotIn('AdGuard Home connection: missing', result.stdout)

    def test_full_extras_preserves_optional_groups_without_core_churn(self):
        for pm, verb in (('apk', 'add'), ('opkg', 'install')):
            with self.subTest(pm=pm):
                result = self.run_script('EASYWRT_FULL=1\nextras', pm=pm, present=CORE_PACKAGES)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.count(f'{pm} update'), 1)
                self.assertIn(f'{pm} {verb} nlbwmon luci-app-nlbwmon', result.stdout)
                self.assertIn(f'{pm} {verb} rrdtool1 luci-app-statistics collectd-mod-interface collectd-mod-rrdtool', result.stdout)
                self.assertNotIn(f'{pm} {verb} ucode-mod-uloop', result.stdout)
                self.assertIn('services-start\nrpcd-reload\n', result.stdout)
                self.assertIn('EASYWRT_FULL=1', result.stdout)
                self.assertNotIn('network restart', result.stdout)
                self.assertNotIn('wifi reload', result.stdout)

    def test_full_after_core_provisioning_reuses_single_feed_refresh(self):
        result = self.run_script('EASYWRT_FULL=1\nensure_core_deps\nextras', pm='apk',
                                 present='ucode-mod-uloop curl ca-bundle')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.count('apk update'), 1)
        self.assertIn('apk add ucode-mod-socket', result.stdout)
        self.assertIn('apk add nlbwmon luci-app-nlbwmon', result.stdout)
        self.assertNotIn('apk add ucode-mod-uloop', result.stdout)

    def test_full_feed_failure_still_reports_summary(self):
        result = self.run_script('EASYWRT_FULL=1\nensure_core_deps\nextras', pm='opkg',
                                 present=CORE_PACKAGES, online='no')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('optional feed refresh failed', result.stderr)
        self.assertIn('Unavailable Activity and Data Usage: missing nlbwmon luci-app-nlbwmon', result.stdout)
        self.assertIn('EasyWRT: Recovery:', result.stdout)


if __name__ == '__main__':
    unittest.main()
