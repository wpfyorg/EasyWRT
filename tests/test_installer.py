"""Run the installer's actual logic against stubbed router tools."""
import hashlib
from pathlib import Path
import os
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SOURCE = (ROOT / 'install.sh').read_text().removesuffix('install_easywrt\n')

CORE_PACKAGES = (
    'ucode-mod-uloop ucode-mod-socket ucode-mod-rtnl ucode-mod-digest '
    'ucode-mod-nl80211 curl ca-bundle'
)
ADGUARD_PACKAGES = 'adguardhome python3-light python3-bcrypt coreutils-stat'
ALL_PLUGINS = (
    'speedtest adguard usteer traffic latency clientid chanai '
    'dns-activity history analytics storage cloud sqm'
)


def run_sh(script, env=None):
    return subprocess.run(['sh'], input=script, capture_output=True, text=True, env=env)


# BusyBox flock on the router; the host may not have one
FLOCK_STUB = 'flock() { shift; "$@"; }\n'
SOURCE_HOST = SOURCE if os.path.exists('/usr/bin/flock') else FLOCK_STUB + SOURCE


def history_hook():
    hook = SOURCE.split("<<'HISTORY' || return 1\n")[1].split('\nHISTORY\n')[0]
    return hook.replace(
        '[ -f /www/luci-static/resources/cortex/history.js ]', ':'
    ).replace(
        'service=/etc/init.d/luci_statistics', 'service=/bin/echo'
    )


HISTORY_STUBS = r'''
ip() { echo "default via 192.0.2.1 dev $dev metric 10"; }
ubus() { :; }
jsonfilter() {
    case "$*" in
        *"@.interface[@.l3_device="*) [ -n "${iface_device:-}" ] && echo "$iface_device" ;;
        *l3_device*) echo br-lan ;;
        *) echo "lan1 lan2" ;;
    esac
}
cat() { case "$1" in */lan1/carrier) echo 1 ;; */lan2/carrier) echo "$second" ;; esac; }
uci() {
    case "$*" in
        changes*) echo "$pending" ;;
        *export*) [ "${list_config:-0}" = 1 ] && printf '\tlist Interfaces %s\n' "$old" ;;
        *delete*) args=$*; echo "delete ${args#*delete }" ;;
        *add_list*) args=$*; echo "add_list ${args#*add_list }" ;;
        *set*) args=$*; echo "set ${args#*set }" ;;
        *commit*) args=$*; echo "commit ${args#*commit }" ;;
        *collectd.Hostname*) echo "$collectd_host" ;;
        *@system*) echo "$system_host" ;;
        *DataDir*) echo "$datadir" ;;
        *collectd_interface.enable*) echo "${interface_enable:-1}" ;;
        *collectd_rrdtool.enable*) echo "${rrdtool_enable:-1}" ;;
        *enable*) echo 1 ;;
        *IgnoreSelected*) echo "$ignore" ;;
        *Interfaces) echo "$old" ;;
        *) echo "uci $*" ;;
    esac
}
sleep() { :; }
rrdtool() {
    echo "$*" >> "${rrdlog:-/dev/null}"
    case "$2" in */interface-"${missing:-}"/if_octets.rrd) return 1 ;; esac
    for n in 1 2 3; do echo "$(date +%s) 1.0 2.0"; done
}
'''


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
        stubs = '''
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
        return run_sh(SOURCE + setup + stubs)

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


class History(unittest.TestCase):
    def run_hook(self, setup, hook=None, datadir=None, host='host', ifaces=('wan', 'pppoe-wan', 'phy0-sta0', 'br-lan', 'lan1')):
        with tempfile.TemporaryDirectory() as tmp:
            datadir = datadir or tmp
            for iface in ifaces:
                path = Path(datadir) / host / f'interface-{iface}'
                path.mkdir(parents=True, exist_ok=True)
                (path / 'if_octets.rrd').write_text('')
            if hook is None:
                hook = history_hook().replace('/etc/init.d/collectd running', 'true')
            script = HISTORY_STUBS + setup.replace('@DATADIR@', datadir) + hook + '\n'
            return run_sh(script)

    def test_uplink_changes_and_custom_settings(self):
        hook = history_hook().replace('/etc/init.d/collectd running', 'true')
        for dev in ('wan', 'pppoe-wan', 'phy0-sta0'):
            for action in ('install', 'ifup', 'ifupdate', 'ifdown'):
                with self.subTest(dev=dev, action=action):
                    result = self.run_hook(
                        f'ACTION={action}; dev={dev}; old="br-lan eth1"; ignore=0; '
                        'pending=; is_list=0; collectd_host=; system_host=host; second=1; '
                        'datadir=@DATADIR@\n',
                        hook=hook,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn(f'Interfaces=br-lan eth1 {dev}\ncommit luci_statistics\nrestart', result.stdout)
                    if action == 'install':
                        self.assertIn('Traffic history verified', result.stdout)
        for second, expected in [(0, 'lan1'), (1, 'br-lan')]:
            with self.subTest(second=second):
                result = self.run_hook(
                    f'ACTION=install; dev=br-lan; old=wan; ignore=0; pending=; is_list=0; '
                    f'collectd_host=; system_host=host; second={second}; datadir=@DATADIR@\n',
                    hook=hook,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f'Traffic history verified on {expected}.', result.stdout)
                self.assertIn('Interfaces=wan ' + ('lan1 ' if not second else '') + 'br-lan\n', result.stdout)
        # LAN uplink through one port: both the port and the bridge archive must have samples.
        for missing in ('br-lan', 'lan1'):
            with self.subTest(missing=missing):
                result = self.run_hook(
                    f'ACTION=install; dev=br-lan; old=wan; ignore=0; pending=; is_list=0; '
                    f'collectd_host=; system_host=host; second=0; missing={missing}; datadir=@DATADIR@\n',
                    hook=hook,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('history verified', result.stdout)
        for settings in ('old="br-lan wan"', 'ignore=1', 'pending=yes', 'old=""'):
            with self.subTest(settings=settings):
                result = self.run_hook(
                    f'ACTION=ifup; dev=wan; old=br-lan; ignore=0; pending=; is_list=0; '
                    f'collectd_host=; system_host=host; second=1; datadir=@DATADIR@; {settings}\n',
                    hook=hook,
                )
                self.assertEqual(result.stdout, '')

    def test_setup_action_enables_service_without_verification_wait(self):
        hook = history_hook().replace('/etc/init.d/collectd running', 'false')
        result = self.run_hook(
            'ACTION=setup; dev=wan; old=wan; ignore=0; pending=; is_list=0; '
            'collectd_host=; system_host=host; second=1; datadir=@DATADIR@\n',
            hook=hook,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('enabled', result.stdout)
        # collectd was not running and the list was already right: setup still starts it
        self.assertIn('start', result.stdout)
        self.assertNotIn('Checking traffic samples', result.stdout)
        self.assertNotIn('History not verified', result.stdout)
        result = self.run_hook(
            'ACTION=setup; dev=wan; old=wan; ignore=0; pending=x; is_list=0; '
            'collectd_host=; system_host=host; second=1; datadir=@DATADIR@\n', hook=hook)
        self.assertEqual(result.returncode, 1)
        self.assertIn('pending changes', result.stdout)

    def test_list_vs_option_interfaces(self):
        base = ('ACTION=ifup; dev=wan; old="br-lan eth1"; ignore=0; pending=; '
                'collectd_host=; system_host=host; second=1; datadir=@DATADIR@\n')
        result = self.run_hook(base + 'list_config=1\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('delete luci_statistics.collectd_interface.Interfaces', result.stdout)
        for dev in ('br-lan', 'eth1', 'wan'):
            self.assertIn(f'add_list luci_statistics.collectd_interface.Interfaces={dev}', result.stdout)
        self.assertNotIn('set luci_statistics.collectd_interface.Interfaces', result.stdout)
        result = self.run_hook(base + 'list_config=0\n')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('set luci_statistics.collectd_interface.Interfaces=br-lan eth1 wan', result.stdout)
        self.assertNotIn('add_list', result.stdout)

    def test_exclusion_list_and_empty_list_untouched(self):
        result = self.run_hook(
            'ACTION=install; dev=wan; pending=; is_list=0; collectd_host=; '
            'system_host=host; second=1; datadir=@DATADIR@; ignore=1; old=wan\n'
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn('History not verified: wan is excluded from interface collection in Statistics.', result.stdout)
        for marker in ('delete luci_statistics', 'add_list', 'set luci_statistics', 'commit luci_statistics'):
            self.assertNotIn(marker, result.stdout)
        result = self.run_hook(
            'ACTION=install; dev=wan; pending=; is_list=0; collectd_host=; '
            'system_host=host; second=1; datadir=@DATADIR@; ignore=0; old=\n'
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        for marker in ('delete luci_statistics', 'add_list', 'set luci_statistics', 'commit luci_statistics'):
            self.assertNotIn(marker, result.stdout)

    def test_pending_changes_message(self):
        result = self.run_hook(
            'ACTION=install; dev=wan; old=wan; ignore=0; pending=yes; is_list=0; '
            'collectd_host=; system_host=host; second=1; datadir=@DATADIR@\n'
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn('History not configured: luci_statistics has pending changes.', result.stdout)

    def test_hostname_and_datadir(self):
        with tempfile.TemporaryDirectory() as tmp:
            rrdlog = Path(tmp) / 'rrd.log'
            path = Path(tmp) / 'collectdhost' / 'interface-wan'
            path.mkdir(parents=True)
            (path / 'if_octets.rrd').write_text('')
            result = self.run_hook(
                'ACTION=install; dev=wan; old=wan; ignore=0; pending=; is_list=0; '
                f'rrdlog={rrdlog}; collectd_host=collectdhost; system_host=syshost; '
                'second=1; datadir=@DATADIR@\n',
                datadir=tmp,
                host='collectdhost',
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('Traffic history verified on wan.', result.stdout)
            self.assertIn(f'fetch {tmp}/collectdhost/interface-wan/if_octets.rrd',
                          rrdlog.read_text())
            path2 = Path(tmp) / 'syshost' / 'interface-wan'
            path2.mkdir(parents=True)
            (path2 / 'if_octets.rrd').write_text('')
            result = self.run_hook(
                'ACTION=install; dev=wan; old=wan; ignore=0; pending=; is_list=0; '
                f'rrdlog={rrdlog}; collectd_host=; system_host=syshost; '
                'second=1; datadir=@DATADIR@\n',
                datadir=tmp,
                host='syshost',
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(f'fetch {tmp}/syshost/interface-wan/if_octets.rrd',
                          rrdlog.read_text())

    def test_not_verified_reasons(self):
        result = self.run_hook(
            'ACTION=install; dev=wan; old=wan; ignore=0; pending=; is_list=0; '
            'collectd_host=; system_host=host; second=1; datadir=@DATADIR@\n'
            'PROC_NET_ROUTE=/nonexistent/route; PROC_NET_IPV6_ROUTE=/nonexistent/ipv6; ip() { return 1; }\n'
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('History not verified: no Internet route yet.', result.stdout)

        no_collectd = history_hook().replace('/etc/init.d/collectd running', 'false')
        result = self.run_hook(
            'ACTION=install; dev=wan; old=wan; ignore=0; pending=; is_list=0; '
            'collectd_host=; system_host=host; second=1; datadir=@DATADIR@\n',
            hook=no_collectd,
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn('History not verified: collectd is not running.', result.stdout)

        result = self.run_hook(
            'ACTION=install; dev=wan; old=wan; ignore=0; pending=; is_list=0; '
            'collectd_host=; system_host=host; second=1; datadir=@DATADIR@\n',
            ifaces=(),
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn('History not verified: RRD file missing for wan.', result.stdout)

        result = self.run_hook(
            'ACTION=install; dev=wan; old=wan; ignore=0; pending=; is_list=0; '
            'collectd_host=; system_host=host; second=1; datadir=@DATADIR@\n'
            'rrdtool() { :; }\n'
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn('History not verified: no recent traffic samples on wan.', result.stdout)

    def test_disabled_statistics_reports_reason_on_install_only(self):
        for settings, message in (
            ('interface_enable=0',
             'History not configured: interface collection is turned off in Statistics.'),
            ('rrdtool_enable=0',
             'History not configured: history storage (RRDtool) is turned off in Statistics.'),
        ):
            with self.subTest(settings=settings):
                result = self.run_hook(
                    'ACTION=install; dev=wan; old=wan; ignore=0; pending=; is_list=0; '
                    f'collectd_host=; system_host=host; second=1; datadir=@DATADIR@; {settings}\n'
                )
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stdout)
                result = self.run_hook(
                    'ACTION=ifup; dev=wan; old=wan; ignore=0; pending=; is_list=0; '
                    f'collectd_host=; system_host=host; second=1; datadir=@DATADIR@; {settings}\n'
                )
                self.assertEqual((result.returncode, result.stdout), (1, ''))

    def test_pppoe_adds_and_verifies_dashboard_device(self):
        result = self.run_hook(
            'ACTION=install; dev=pppoe-wan; old="br-lan"; ignore=0; pending=; is_list=0; '
            'collectd_host=; system_host=host; second=1; iface_device=wan; datadir=@DATADIR@\n'
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Interfaces=br-lan pppoe-wan wan\ncommit luci_statistics\nrestart', result.stdout)
        self.assertIn('Checking traffic samples on wan...', result.stdout)
        self.assertIn('Traffic history verified on wan.', result.stdout)
        # Verification must fail when the dashboard device archive is missing, even if pppoe-wan exists.
        result = self.run_hook(
            'ACTION=install; dev=pppoe-wan; old="br-lan"; ignore=0; pending=; is_list=0; '
            'collectd_host=; system_host=host; second=1; iface_device=wan; datadir=@DATADIR@\n',
            ifaces=('pppoe-wan',),
        )
        self.assertEqual(result.returncode, 1)
        self.assertIn('History not verified: RRD file missing for wan.', result.stdout)

    def test_wifi_wan_device_not_duplicated(self):
        result = self.run_hook(
            'ACTION=install; dev=phy0-sta0; old="br-lan"; ignore=0; pending=; is_list=0; '
            'collectd_host=; system_host=host; second=1; iface_device=phy0-sta0; datadir=@DATADIR@\n'
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Interfaces=br-lan phy0-sta0\ncommit luci_statistics\nrestart', result.stdout)
        self.assertNotIn('phy0-sta0 phy0-sta0', result.stdout)
        self.assertIn('Traffic history verified on phy0-sta0.', result.stdout)

    def test_setup_history_always_writes_hook(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = SOURCE.replace('/etc/hotplug.d', tmp + '/hotplug')
            setup = '''pm=apk
installed() { return 1; }
sleep() { :; }
setup_history
'''
            result = run_sh(source + setup)
            self.assertEqual(result.returncode, 0, result.stderr)
            hook = Path(tmp) / 'hotplug' / 'iface' / '95-easywrt-history'
            self.assertTrue(hook.exists())
            self.assertIn('# Managed by EasyWRT', hook.read_text())


class PluginSelection(unittest.TestCase):
    STUBS = r'''
installed() {
    case " ${present:-} " in
        *" $1 "*) return 0 ;;
        *) return 1 ;;
    esac
}
has_tty() { return "${tty:-1}"; }
sleep() { :; }
'''

    def choose(self, env='', present='', tty='1'):
        setup = f"present='{present}'\ntty={tty}\n{env}\nchoose_plugins\necho \"SELECTED=$selected_plugins\"\n"
        return run_sh(SOURCE + self.STUBS + setup)

    def test_env_ids_commas_all_none_and_unknown(self):
        result = self.choose("EASYWRT_PLUGINS='speedtest,adguard traffic'")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('SELECTED=speedtest adguard traffic', result.stdout)
        result = self.choose("EASYWRT_PLUGINS=all")
        self.assertIn(f'SELECTED={ALL_PLUGINS}', result.stdout)
        result = self.choose("EASYWRT_PLUGINS=none")
        self.assertIn('SELECTED=\n', result.stdout)
        result = self.choose("EASYWRT_PLUGINS='speedtest bogus adguard'")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('SELECTED=speedtest adguard', result.stdout)
        self.assertIn("Unknown plugin 'bogus'", result.stderr)

    def test_legacy_full(self):
        result = self.choose('EASYWRT_FULL=1')
        self.assertIn(f'SELECTED={ALL_PLUGINS}', result.stdout)

    def test_no_tty_selects_none_and_explains(self):
        result = self.choose('', tty='1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('SELECTED=\n', result.stdout)
        self.assertIn('Settings > Management > Guided setup or Settings > Add-ons', result.stdout)
        result = self.choose('EASYWRT_FULL=0', tty='1')
        self.assertIn('SELECTED=\n', result.stdout)

    def test_storage_goes_before_cloud_in_either_order(self):
        for env in ("EASYWRT_PLUGINS=cloud,storage", "EASYWRT_PLUGINS=storage,cloud"):
            with self.subTest(env=env):
                self.assertIn('SELECTED=storage cloud\n', self.choose(env).stdout)

    def test_already_installed_skipped(self):
        result = self.choose("EASYWRT_PLUGINS='speedtest adguard'", present='easywrt-addon-speedtest')
        self.assertIn('SELECTED=adguard', result.stdout)

    def test_review_blockers_drop_ids_and_job_success(self):
        stubs = r'''
installed() { return 1; }
sleep() { echo sleep; }
ubus() {
    case "$*" in
        *"easywrt.addons review"*) printf '%s\n' "$review_json" ;;
        *"easywrt.addons apply"*) echo "APPLY $*" >> "$log"; printf '%s\n' "$apply_json" ;;
        *"easywrt.addons job_status"*) echo "JOB $*" >> "$log"; printf '%s\n' "$job_json" ;;
        *) return 1 ;;
    esac
}
jsonfilter() {
    expr=
    while [ $# -gt 0 ]; do
        case "$1" in -e) expr=$2; shift 2 ;; *) shift ;; esac
    done
    data=$(cat)
    case "$expr" in
        '@.blockers[*]') echo 'uSteer needs Wi-Fi mode.' ;;
        *"@.id='usteer'].action"*) echo blocked ;;
        *"@.id='usteer'].reason"*) echo 'uSteer needs Wi-Fi mode.' ;;
        *"@.id='speedtest'].action"*) echo install ;;
        *"@.id='speedtest'].reason"*) : ;;
        '@.job.id') echo job1 ;;
        '@.done') echo true ;;
        '@.result.results[@.id='"'"'speedtest'"'"'].ok') echo true ;;
        '@.result.results[@.id='"'"'speedtest'"'"'].error') : ;;
        *) : ;;
    esac
}
install_plugins 'speedtest usteer'
'''
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / 'log'
            setup = f'''log={log}
review_json='{{"blockers":["uSteer needs Wi-Fi mode."]}}'
apply_json='{{"ok":true,"job":{{"id":"job1"}}}}'
job_json='{{"done":true,"ok":true,"result":{{"results":[{{"id":"speedtest","ok":true}}]}}}}'
'''
            result = run_sh(SOURCE + setup + stubs)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('EasyWRT: uSteer needs Wi-Fi mode.', result.stdout)
            self.assertIn('EasyWRT: Installed Speed Test.', result.stdout)
            logged = log.read_text()
            self.assertIn('APPLY call easywrt.addons apply {"ids":["speedtest"],"operation":"install","confirm":true}', logged)
            self.assertNotIn('"ids":["speedtest","usteer"]', logged)
            self.assertIn('JOB call easywrt.addons job_status {"id":"job1"}', logged)

    def test_review_retries_transient_and_rejects_malformed(self):
        stubs = r'''
installed() { return 1; }
sleep() { echo SLEEP >> "$log"; }
ubus() {
    case "$*" in
        *"easywrt.addons review"*)
            n=0
            [ -f "$state" ] && n=$(cat "$state")
            n=$((n + 1))
            echo "$n" > "$state"
            echo "REVIEW $n" >> "$log"
            if [ "$mode" = malformed ]; then
                printf '%s\n' 'not json {{{'
                return 0
            fi
            if [ "$n" -lt 3 ]; then return 0; fi
            printf '%s\n' '{"items":[{"id":"speedtest","action":"install"}]}'
            ;;
        *"easywrt.addons apply"*)
            echo "APPLY $*" >> "$log"
            printf '%s\n' '{"ok":true,"job":{"id":"job1"}}' ;;
        *"easywrt.addons job_status"*)
            printf '%s\n' '{"done":true,"ok":true,"result":{"results":[{"id":"speedtest","ok":true}]}}' ;;
        *) return 1 ;;
    esac
}
jsonfilter() {
    expr=
    while [ $# -gt 0 ]; do
        case "$1" in -e) expr=$2; shift 2 ;; *) shift ;; esac
    done
    data=$(cat)
    case "$expr" in
        '@.items')
            case "$data" in *'"items"'*) echo ok ;; *) return 1 ;; esac ;;
        '@.blockers[*]') : ;;
        *"@.id='speedtest'].action"*) echo install ;;
        *"@.id='speedtest'].reason"*) : ;;
        '@.job.id') echo job1 ;;
        '@.done') echo true ;;
        *".ok") echo true ;;
        *".error") : ;;
        *) : ;;
    esac
}
install_plugins speedtest
'''
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / 'log'
            setup = f'log={log}; mode=transient; state={tmp}/state1\n'
            result = run_sh(SOURCE + setup + stubs)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('EasyWRT: Installed Speed Test.', result.stdout)
            lines = log.read_text().splitlines()
            self.assertEqual(lines.count('SLEEP'), 2)
            self.assertIn('APPLY call easywrt.addons apply {"ids":["speedtest"],"operation":"install","confirm":true}', lines)
            log.unlink()
            setup = f'log={log}; mode=malformed; state={tmp}/state2\n'
            result = run_sh(SOURCE + setup + stubs)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('EasyWRT: Could not review plugins. Install them later from Settings > Add-ons.', result.stderr)
            lines = log.read_text().splitlines()
            self.assertEqual(lines.count('SLEEP'), 4)
            self.assertFalse(any(line.startswith('APPLY ') for line in lines))

    def test_apply_retries_only_empty_response(self):
        stubs = r'''
installed() { return 1; }
sleep() { echo SLEEP >> "$log"; }
ubus() {
    case "$*" in
        *"easywrt.addons review"*) printf '%s\n' '{"items":[{"id":"speedtest","action":"install"}]}' ;;
        *"easywrt.addons apply"*)
            n=0
            [ -f "$state" ] && n=$(cat "$state")
            n=$((n + 1))
            echo "$n" > "$state"
            echo "APPLY $n" >> "$log"
            if [ "$mode" = empty ] && [ "$n" -lt 2 ]; then return 0; fi
            if [ "$mode" = busy ]; then printf '%s\n' '{"ok":false,"reason":"busy"}'; return 0; fi
            printf '%s\n' '{"ok":true,"job":{"id":"job1"}}' ;;
        *"easywrt.addons job_status"*)
            printf '%s\n' '{"done":true,"ok":true,"result":{"results":[{"id":"speedtest","ok":true}]}}' ;;
        *) return 1 ;;
    esac
}
jsonfilter() {
    expr=
    while [ $# -gt 0 ]; do
        case "$1" in -e) expr=$2; shift 2 ;; *) shift ;; esac
    done
    data=$(cat)
    case "$expr" in
        '@.items') echo ok ;;
        '@.blockers[*]') : ;;
        *"@.id='speedtest'].action"*) echo install ;;
        *"@.id='speedtest'].reason"*) : ;;
        '@.job.id') case "$data" in *'"job"'*) echo job1 ;; *) return 1 ;; esac ;;
        '@.reason') case "$data" in *'"reason":"busy"'*) echo busy ;; esac ;;
        '@.done') echo true ;;
        *".ok") echo true ;;
        *".error") : ;;
        *) : ;;
    esac
}
install_plugins speedtest
'''
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / 'log'
            setup = f'log={log}; mode=empty; state={tmp}/state1\n'
            result = run_sh(SOURCE + setup + stubs)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('EasyWRT: Installed Speed Test.', result.stdout)
            lines = log.read_text().splitlines()
            self.assertEqual(lines.count('SLEEP'), 1)
            self.assertEqual(lines.count('APPLY 2'), 1)
            log.unlink()
            setup = f'log={log}; mode=busy; state={tmp}/state2\n'
            result = run_sh(SOURCE + setup + stubs)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('EasyWRT: Could not install Speed Test: busy', result.stderr)
            lines = log.read_text().splitlines()
            self.assertEqual(lines.count('SLEEP'), 0)
            self.assertEqual(lines.count('APPLY 1'), 1)

    def test_job_polling_success_and_failure(self):
        stubs = r'''
installed() { return 1; }
sleep() { echo sleep; }
ubus() {
    case "$*" in
        *job_status*)
            n=0
            [ -f "$state" ] && n=$(cat "$state")
            n=$((n + 1))
            echo "$n" > "$state"
            if [ "$mode" = success ] && [ "$n" -lt 2 ]; then
                printf '%s\n' '{"done":false}'
            elif [ "$mode" = success ]; then
                printf '%s\n' '{"done":true,"ok":true,"result":{"results":[{"id":"speedtest","ok":true}]}}'
            else
                printf '%s\n' '{"done":true,"ok":false,"result":{"results":[{"id":"speedtest","ok":false,"error":"package not found"}]}}'
            fi ;;
        *) return 1 ;;
    esac
}
jsonfilter() {
    expr=
    while [ $# -gt 0 ]; do
        case "$1" in -e) expr=$2; shift 2 ;; *) shift ;; esac
    done
    data=$(cat)
    case "$expr" in
        '@.done') case "$data" in *'"done":true'*) echo true ;; *) echo false ;; esac ;;
        '@.result.results[@.id='"'"'speedtest'"'"'].ok') case "$data" in *'"ok":true'*) echo true ;; *) echo false ;; esac ;;
        '@.result.results[@.id='"'"'speedtest'"'"'].error') case "$data" in *'"error":"package not found"'*) echo 'package not found' ;; esac ;;
        *) : ;;
    esac
}
poll_job job1 speedtest
'''
        with tempfile.TemporaryDirectory() as tmp:
            result = run_sh(SOURCE + f"state='{tmp}/state'; mode=success\n" + stubs)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('sleep\nEasyWRT: Installed Speed Test.', result.stdout)
            result = run_sh(SOURCE + f"state='{tmp}/state2'; mode=failure\n" + stubs)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('EasyWRT: Could not install Speed Test: package not found', result.stdout)

    def test_job_polling_stops_when_job_is_missing(self):
        stubs = r'''
sleep() { echo sleep; }
ubus() { printf '%s\n' "{\"done\":true,\"ok\":false,\"error\":\"$job_error\"}"; }
jsonfilter() {
    expr=
    while [ $# -gt 0 ]; do
        case "$1" in -e) expr=$2; shift 2 ;; *) shift ;; esac
    done
    data=$(cat)
    case "$expr" in
        '@.error') case "$data" in *'"error":"not_found"'*) echo not_found ;; *'"error":"invalid_id"'*) echo invalid_id ;; esac ;;
        '@.done') echo true ;;
        *) : ;;
    esac
}
poll_job job1 speedtest
'''
        for error in ('not_found', 'invalid_id'):
            with self.subTest(error=error):
                result = run_sh(SOURCE + f"job_error={error}\n" + stubs)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('EasyWRT: Plugin installation status is unavailable. Check Settings > Add-ons.', result.stderr)
                self.assertNotIn('sleep', result.stdout)

    def test_feed_packages_only_for_installed_plugins(self):
        stubs = r'''
installed() { case " ${present:-} " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
record() {
    echo "$pm $*"
    if [ "$1" = update ]; then return 0; fi
    if [ "$1" = add ] || [ "$1" = install ]; then
        shift
        for pkg in "$@"; do present="$present $pkg "; done
    fi
    return 0
}
apk() { record "$@"; }
opkg() { record "$@"; }
ubus() { return 1; }
sleep() { :; }
install_plugin_feed_packages
'''
        for pm, verb in [('apk', 'add'), ('opkg', 'install')]:
            with self.subTest(pm=pm):
                result = run_sh(SOURCE + f"pm={pm}; present=' easywrt-addon-history '; feeds_refreshed=0\n" + stubs)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.count(f'{pm} update'), 1)
                if pm == 'apk':
                    for pkg in ('luci-app-statistics', 'rrdtool1', 'collectd-mod-interface', 'collectd-mod-rrdtool'):
                        self.assertIn(f'apk add {pkg}\n', result.stdout)
                else:
                    self.assertIn(f'opkg {verb} luci-app-statistics rrdtool1 collectd-mod-interface collectd-mod-rrdtool', result.stdout)
                self.assertNotIn('adguardhome', result.stdout)
                self.assertNotIn('nlbwmon', result.stdout)
                self.assertNotIn('ucode-mod-socket', result.stdout)
        result = run_sh(SOURCE + "pm=apk; present=' easywrt-addon-history easywrt-addon-adguard '; feeds_refreshed=0\n" + stubs)
        self.assertNotIn('adguardhome', result.stdout)
        self.assertNotIn('python3-light', result.stdout)
        result = run_sh(SOURCE + "pm=apk; present=' easywrt-addon-traffic '; feeds_refreshed=0\n" + stubs)
        self.assertIn('apk add nlbwmon\n', result.stdout)
        self.assertIn('apk add luci-app-nlbwmon\n', result.stdout)

    def test_apk_plugin_packages_install_one_at_a_time_and_report_failures(self):
        stubs = r'''
installed() { case " ${present:-} " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
sleep() { :; }
ubus() { return 1; }
apk() {
    echo "apk $*"
    if [ "$1" = add ] && [ "$2" = rrdtool1 ]; then return 1; fi
    if [ "$1" = add ]; then present="$present $2 "; fi
    return 0
}
install_plugin_feed_packages
'''
        result = run_sh(SOURCE + "pm=apk; present=' easywrt-addon-history '; feeds_refreshed=0\n" + stubs)
        self.assertEqual(result.returncode, 0, result.stderr)
        for pkg in ('luci-app-statistics', 'rrdtool1', 'collectd-mod-interface', 'collectd-mod-rrdtool'):
            self.assertIn(f'apk add {pkg}\n', result.stdout)
        self.assertIn('EasyWRT: Some plugin packages could not be installed: rrdtool1', result.stderr)
        self.assertNotIn('luci-app-statistics\n', result.stderr.split('could not be installed: ')[1])

    def test_dependency_report_missing_packages_and_fallback(self):
        stubs = r'''
installed() { case " ${present:-} " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
sleep() { :; }
ubus() { printf '%s\n' '{"modules":{"history":{"installed":true,"missing":["luci-app-statistics"]}}}'; }
jsonfilter() {
    expr=
    while [ $# -gt 0 ]; do
        case "$1" in -e) expr=$2; shift 2 ;; *) shift ;; esac
    done
    cat >/dev/null
    case "$expr" in
        *"@.modules['history'].installed"*) echo true ;;
        *"@.modules['history'].missing"*) echo luci-app-statistics ;;
        *) return 1 ;;
    esac
}
record() {
    echo "$pm $*"
    if [ "$1" = update ]; then return 0; fi
    shift
    for pkg in "$@"; do present="$present $pkg "; done
}
apk() { record "$@"; }
opkg() { record "$@"; }
install_plugin_feed_packages
'''
        result = run_sh(SOURCE + "pm=apk; present=' easywrt-addon-history '; feeds_refreshed=0\n" + stubs)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('apk update\napk add luci-app-statistics', result.stdout)
        self.assertNotIn('collectd-mod-rrdtool', result.stdout)
        result = run_sh(SOURCE + "pm=apk; present=' easywrt-addon-history '; feeds_refreshed=0\n" + stubs.replace(
            'ubus() { printf \'%s\\n\' \'{"modules":{"history":{"installed":true,"missing":["luci-app-statistics"]}}}\'; }',
            'ubus() { return 1; }',
        ))
        for pkg in ('luci-app-statistics', 'rrdtool1', 'collectd-mod-interface', 'collectd-mod-rrdtool'):
            self.assertIn(f'apk add {pkg}', result.stdout)


class CoreProvisioning(unittest.TestCase):
    def run_script(self, body, pm='apk', present='', online='yes', fail='', ubus_json='', rpcd_fail=''):
        source = SOURCE.replace('[ -x /etc/init.d/rpcd ] && /etc/init.d/rpcd reload', 'rpcd_reload')
        source = source.replace('[ -x /usr/libexec/easywrt-services ]', 'true')
        source = source.replace('/usr/libexec/easywrt-services start', 'echo services-start')
        source = source.replace('/etc/init.d/rpcd reload >/dev/null 2>&1 || :', 'echo rpcd-reload')
        source = source.replace('    /etc/init.d/rpcd reload || :', '    echo rpcd-reload')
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
sleep() { :; }
setup_history() { :; }
wait_addons_rpc() { return 0; }
install_plugins() { for id in $1; do present="$present $(plugin_package "$id") "; done; }
ubus() {
    if [ "$*" = 'call easywrt dependencies' ] && [ -n "$ubus_json" ]; then
        printf '%s\n' "$ubus_json"
        return 0
    fi
    return 1
}
'''
        return run_sh(source + setup + stubs + body)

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

    def test_feed_refresh_failure_continues_and_reports_installed_plugins(self):
        result = self.run_script('ensure_core_deps\nfeature_summary', pm='apk', online='no',
                                 present='easywrt-addon-traffic easywrt-addon-history easywrt-addon-adguard')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('apk add', result.stdout)
        self.assertNotIn('apk install', result.stdout)
        self.assertIn('Could not refresh', result.stderr)
        self.assertIn('ucode-mod-uloop', result.stderr)
        self.assertIn('Unavailable Live traffic stream: missing ucode-mod-uloop', result.stdout)
        self.assertIn('Unavailable Activity and Data Usage: missing nlbwmon luci-app-nlbwmon', result.stdout)
        self.assertIn('Unavailable Historical throughput: missing luci-app-statistics rrdtool1 collectd-mod-interface collectd-mod-rrdtool', result.stdout)
        self.assertIn('Set up AdGuard Home in Settings > AdGuard Home.', result.stdout)
        self.assertNotIn('router sign-in', result.stdout)
        self.assertNotIn('Unavailable Client identification', result.stdout)
        self.assertIn('Settings > Management', result.stdout)

    def test_unselected_plugins_not_reported(self):
        result = self.run_script('feature_summary', pm='apk', present=CORE_PACKAGES, ubus_json='not json')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('Unavailable', result.stdout)
        self.assertIn('All installed plugin dependencies are available.', result.stdout)

    def test_partial_core_package_failure_reports_exact_missing_name(self):
        present = (CORE_PACKAGES.replace('ucode-mod-socket ', '') + ' ' +
                   ADGUARD_PACKAGES + ' easywrt-addon-clientid easywrt-addon-adguard')
        result = self.run_script('ensure_core_deps\nfeature_summary', pm='apk',
                                 present=present, fail='ucode-mod-socket')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Core runtime package unavailable: ucode-mod-socket', result.stderr)
        self.assertIn('Unavailable Client identification: missing ucode-mod-socket', result.stdout)
        self.assertNotIn('AdGuard Home', result.stdout)

    def test_ubus_dependency_report_parsed(self):
        present = CORE_PACKAGES + ' ' + ADGUARD_PACKAGES + ' easywrt-addon-traffic easywrt-addon-history easywrt-addon-adguard'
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
        present = CORE_PACKAGES + ' ' + ADGUARD_PACKAGES + ' easywrt-addon-traffic easywrt-addon-history easywrt-addon-adguard'
        result = self.run_script('feature_summary', pm='opkg', present=present, ubus_json='not json')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Unavailable Activity and Data Usage: missing nlbwmon luci-app-nlbwmon', result.stdout)
        self.assertIn('Unavailable Historical throughput: missing luci-app-statistics rrdtool1 collectd-mod-interface collectd-mod-rrdtool', result.stdout)
        self.assertNotIn('AdGuard Home connection: missing', result.stdout)

    def test_extras_none_selected_no_plugin_work(self):
        result = self.run_script('EASYWRT_PLUGINS=none\nextras', pm='apk', present=CORE_PACKAGES)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('apk add', result.stdout)
        self.assertIn('services-start\nrpcd-reload\n', result.stdout)

    def test_extras_chosen_plugin_installs_feed_packages_only_for_it(self):
        result = self.run_script('EASYWRT_PLUGINS=history\nextras', pm='apk', present=CORE_PACKAGES)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.count('apk update'), 1)
        for pkg in ('luci-app-statistics', 'rrdtool1', 'collectd-mod-interface', 'collectd-mod-rrdtool'):
            self.assertIn(f'apk add {pkg}', result.stdout)
        self.assertNotIn('nlbwmon', result.stdout)
        self.assertNotIn('adguardhome', result.stdout)
        self.assertIn('services-start\nrpcd-reload\n', result.stdout)

    def test_full_after_core_provisioning_reuses_single_feed_refresh(self):
        result = self.run_script('EASYWRT_FULL=1\nensure_core_deps\nextras', pm='apk',
                                 present='ucode-mod-uloop curl ca-bundle')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.count('apk update'), 1)
        self.assertIn('apk add ucode-mod-socket', result.stdout)
        for pkg in ('nlbwmon', 'luci-app-nlbwmon', 'luci-app-statistics'):
            self.assertIn(f'apk add {pkg}', result.stdout)
        self.assertNotIn('adguardhome', result.stdout)
        self.assertNotIn('apk add ucode-mod-uloop', result.stdout)

    def test_feed_failure_does_not_undo_core_and_reports_recovery(self):
        # An offline router: the refresh and the package installs both fail.
        result = self.run_script('EASYWRT_PLUGINS=history\nensure_core_deps\nextras', pm='opkg',
                                 present=CORE_PACKAGES, online='no', fail='luci-app-statistics')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Some opkg feeds could not be refreshed', result.stderr)
        self.assertIn('Missing plugin packages', result.stderr)
        self.assertIn('Settings > Management', result.stderr)
        self.assertIn('Unavailable Historical throughput', result.stdout)
        self.assertIn('EasyWRT: Recovery:', result.stdout)

    def test_one_bad_feed_still_installs_plugin_packages(self):
        result = self.run_script('EASYWRT_PLUGINS=history\nextras', pm='apk', present=CORE_PACKAGES, online='no')
        self.assertEqual(result.returncode, 0, result.stderr)
        for pkg in ('luci-app-statistics', 'rrdtool1', 'collectd-mod-interface', 'collectd-mod-rrdtool'):
            self.assertIn(f'apk add {pkg}', result.stdout)
        self.assertNotIn('Missing plugin packages', result.stderr)


class InternetAndModes(unittest.TestCase):
    def test_uplink_from_proc_fallbacks(self):
        with tempfile.TemporaryDirectory() as tmp:
            route4 = Path(tmp) / 'route'
            route4.write_text(
                'Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT\n'
                'pppoe-wan 00000000 00000000 0003 0 0 0 00000000 0 0 0\n'
                'eth0.2 00000000 00000000 0003 0 0 0 00000000 0 0 0\n'
                'down0 00000000 00000000 0002 0 0 0 00000000 0 0 0\n'
                'lo 00000000 00000000 0003 0 0 0 00000000 0 0 0\n'
            )
            route6 = Path(tmp) / 'ipv6_route'
            route6.write_text(
                '00000000000000000000000000000000 00 00000000000000000000000000000000 00 '
                '00000000000000000000000000000000 00000400 00000000 00000000 00000003 phy0-sta0\n'
                '00000000000000000000000000000000 00 00000000000000000000000000000000 00 '
                '00000000000000000000000000000000 00000400 00000000 00000000 00000203 wlan0\n'
                '00000000000000000000000000000000 00 00000000000000000000000000000000 00 '
                '00000000000000000000000000000000 00000400 00000000 00000000 00000003 lo\n'
            )
            stubs = r'''
ip() { return 1; }
ubus() { return 1; }
jsonfilter() { :; }
uplink_devices
'''
            script = (SOURCE + f"PROC_NET_ROUTE='{route4}'; PROC_NET_IPV6_ROUTE='{route6}'\n" + stubs)
            result = run_sh(script)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), 'pppoe-wan eth0.2 phy0-sta0')

    def test_uplink_from_ip_routes_handles_from_pppoe_wifi_vlan_and_dedupe(self):
        stubs = r'''
ip() {
    case "$*" in
        '-4 route show default')
            echo 'default from 192.0.2.1 via 192.0.2.254 dev pppoe-wan proto static metric 10'
            echo 'default via 192.0.2.1 dev eth0.2'
            echo 'default via 192.0.2.1 dev pppoe-wan' ;;
        '-6 route show default')
            echo 'default from 2001:db8::/64 via fe80::1 dev phy0-sta0 metric 1024'
            echo 'default via fe80::1 dev phy0-sta0' ;;
    esac
}
ubus() { return 1; }
jsonfilter() { :; }
uplink_devices
'''
        result = run_sh(SOURCE + stubs)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), 'pppoe-wan eth0.2 phy0-sta0')

    def test_check_internet_and_download_failure_message(self):
        result = run_sh(SOURCE + "uplink_devices() { echo wan; }\ncheck_internet\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('EasyWRT: Internet connection via wan.', result.stdout)
        result = run_sh(SOURCE + "uplink_devices() { :; }\ncheck_internet\n")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('No Internet route. Connect the WAN or set a gateway, then run the installer again.', result.stderr)
        result = run_sh(SOURCE + "dir=/tmp; wget() { return 1; }\ndownload file version digest\n")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('DNS', result.stderr)
        self.assertIn('router clock', result.stderr)

    def fresh_script(self, workdir, log):
        return f'''workdir='{workdir}'
log='{log}'
lock='{workdir}/install.lock'
theme_current=0
catalog_current=0
preflight() {{ pm=apk; }}
check_internet() {{ echo CHECK_INTERNET >> "$log"; }}
ensure_bootstrap() {{ :; }}
ensure_core_deps() {{ :; }}
extras() {{ echo EXTRAS >> "$log"; }}
mktemp() {{ echo "$workdir"; }}
download() {{ echo "DOWNLOAD $1 $2 $3" >> "$log"; : > "$workdir/$1"; }}
tar() {{ :; }}
sha256sum() {{ echo "SHA256 $*" >> "$log"; return 0; }}
uci() {{ case "$*" in '-q get luci.main.mediaurlbase') echo /luci-static/easywrt ;; esac; }}
installed() {{ return 1; }}
installed_at() {{
    case "$1:$2" in
        "luci-theme-easywrt:$version") [ "$theme_current" = 1 ] ;;
        "easywrt-pilot-catalog:$version") [ "$catalog_current" = 1 ] ;;
        *) return 1 ;;
    esac
}}
apk() {{
    echo "APK $*" >> "$log"
    case "$*" in *easywrt-pilot-catalog*) catalog_current=1 ;; esac
    return 0
}}
sh() {{
    echo "SH $*" >> "$log"
    case "$*" in *" apply "*) theme_current=1 ;; esac
    return 0
}}
install_easywrt
'''

    def test_installer_lock_blocks_concurrent_run_and_is_released(self):
        with tempfile.TemporaryDirectory() as tmp:
            lock = Path(tmp) / 'lock'
            lock.symlink_to(str(os.getpid()))
            # A live owner blocks; a lock left by a dead run is taken over.
            script = f'''lock='{lock}'
preflight() {{ echo PREFLIGHT; }}
installed_at() {{ return 0; }}
extras() {{ :; }}
install_easywrt
'''
            result = run_sh(SOURCE_HOST + script)
            self.assertEqual(result.returncode, 1)
            self.assertIn('Another EasyWRT installation is running. Wait for it to finish, then try again.', result.stderr)
            self.assertNotIn('PREFLIGHT', result.stdout)
            self.assertTrue(lock.is_symlink())
            version = subprocess.check_output(['sh', ROOT / 'install.sh', '--version'], text=True).strip()
            self.assertEqual(version, '1.1.0-r40')
            self.assertTrue(lock.is_symlink())
            lock.unlink()
            lock.symlink_to('999999')
            result = run_sh(SOURCE_HOST + script)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('PREFLIGHT', result.stdout)
            self.assertFalse(os.path.lexists(lock))
            for preflight in ('preflight() { :; }', "preflight() { fail 'preflight failed'; }"):
                lock2 = Path(tmp) / ('lock2' if ':' in preflight else 'lock3')
                script = f'''lock='{lock2}'
{preflight}
installed_at() {{ return 0; }}
extras() {{ :; }}
install_easywrt
'''
                result = run_sh(SOURCE_HOST + script)
                self.assertEqual(result.returncode, 0 if ':' in preflight else 1, result.stderr)
                self.assertFalse(os.path.lexists(lock2))

    def test_installer_lock_requires_owner_pid_and_only_removes_own_lock(self):
        with tempfile.TemporaryDirectory() as tmp:
            lock = Path(tmp) / 'lock'
            script = f'''lock='{lock}'
preflight() {{ echo PREFLIGHT; }}
installed_at() {{ return 0; }}
extras() {{ :; }}
install_easywrt
'''
            # a non-numeric owner id blocks
            lock.symlink_to('bad')
            result = run_sh(SOURCE_HOST + script)
            self.assertEqual(result.returncode, 1)
            self.assertIn('Another EasyWRT installation is running.', result.stderr)
            self.assertNotIn('PREFLIGHT', result.stdout)
            self.assertTrue(lock.is_symlink())
            # release_lock leaves a link owned by another pid
            lock.unlink()
            lock.symlink_to('12345')
            result = run_sh(SOURCE + f'''lock='{lock}'
release_lock
''')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(lock.is_symlink())
            # a lock path that cannot be created fails instead of looping
            missing = Path(tmp) / 'missing' / 'lock'
            script = f'''lock='{missing}'
preflight() {{ echo PREFLIGHT; }}
installed_at() {{ return 0; }}
extras() {{ :; }}
install_easywrt
'''
            result = run_sh(SOURCE_HOST + script)
            self.assertEqual(result.returncode, 1)
            self.assertIn('Cannot create the installer lock.', result.stderr)
            self.assertNotIn('PREFLIGHT', result.stdout)

    def test_fresh_install_uses_core_then_installs_catalog(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'work'
            work.mkdir()
            (work / 'easywrt-pilot-catalog-1.1.0-r40.apk').write_text('')
            log = Path(tmp) / 'log'
            result = run_sh(SOURCE + self.fresh_script(str(work), str(log)))
            self.assertEqual(result.returncode, 0, result.stderr)
            lines = log.read_text().splitlines()
            self.assertIn('CHECK_INTERNET', lines)
            self.assertIn(f'SH {work}/stage-install.sh stage --artifacts {work} '
                          f'--stage {work}/stage --mode core --pm apk', lines)
            self.assertTrue(any(line.startswith('SH ') and ' apply ' in line for line in lines))
            self.assertIn(f'APK --no-network add --force-non-repository --allow-untrusted {work}/easywrt-pilot-catalog-1.1.0-r40.apk', lines)
            self.assertEqual(lines[-1], 'EXTRAS')
            self.assertLess(lines.index('CHECK_INTERNET'), next(i for i, line in enumerate(lines) if line.startswith('DOWNLOAD ')))
            self.assertLess(next(i for i, line in enumerate(lines) if line.startswith('SH ') and 'stage' in line),
                            next(i for i, line in enumerate(lines) if line.startswith('APK ')))

    def test_upgrade_keeps_full_mode_and_skips_catalog_step(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'work'
            work.mkdir()
            log = Path(tmp) / 'log'
            script = f'''workdir='{work}'
log='{log}'
lock='{work}/install.lock'
theme_current=0
catalog_current=0
preflight() {{ pm=apk; }}
check_internet() {{ echo CHECK_INTERNET >> "$log"; }}
ensure_bootstrap() {{ :; }}
ensure_core_deps() {{ :; }}
extras() {{ echo EXTRAS >> "$log"; }}
mktemp() {{ echo "$workdir"; }}
download() {{ echo "DOWNLOAD $1 $2 $3" >> "$log"; : > "$workdir/$1"; }}
tar() {{ :; }}
sha256sum() {{ echo "SHA256 $*" >> "$log"; return 0; }}
uci() {{ case "$*" in '-q get luci.main.mediaurlbase') echo /luci-static/easywrt ;; esac; }}
installed() {{ return 0; }}
installed_at() {{
    case "$1:$2" in
        "luci-theme-easywrt:1.1.0-r25") return 0 ;;
        *:1.1.0-r25) return 0 ;;
        "luci-theme-easywrt:$version") [ "$theme_current" = 1 ] ;;
        "easywrt-pilot-catalog:$version") [ "$catalog_current" = 1 ] ;;
        *) return 1 ;;
    esac
}}
apk() {{ echo "APK $*" >> "$log"; return 0; }}
sh() {{
    echo "SH $*" >> "$log"
    case "$*" in *" apply "*) theme_current=1; catalog_current=1 ;; esac
    return 0
}}
install_easywrt
'''
            result = run_sh(SOURCE_HOST + script)
            self.assertEqual(result.returncode, 0, result.stderr)
            lines = log.read_text().splitlines()
            self.assertTrue(any(line.startswith('SH ') and '--mode full' in line for line in lines))
            self.assertFalse(any(line.startswith('APK ') for line in lines))
            self.assertIn('EXTRAS', lines)

    def test_already_at_version_skips_download(self):
        script = '''lock=/tmp/easywrt-test-lock-$$
preflight() { pm=apk; }
check_internet() { echo CHECK_INTERNET; }
installed_at() { return 0; }
download() { echo DOWNLOAD; }
extras() { echo EXTRAS; }
install_easywrt
'''
        result = run_sh(SOURCE_HOST + script)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('DOWNLOAD', result.stdout)
        self.assertNotIn('CHECK_INTERNET', result.stdout)
        self.assertIn('EXTRAS', result.stdout)

    def test_low_tmp_space_stops_before_download(self):
        script = """preflight() { pm=apk; }
check_internet() { :; }
installed_at() { return 1; }
installed() { return 1; }
df() { printf 'Filesystem 1K-blocks Used Available Use%% Mounted on\\ntmpfs 250000 247000 3000 99%% /tmp\\n'; }
mktemp() { echo MKTEMP; }
download() { echo DOWNLOAD; }
install_easywrt
"""
        result = run_sh(SOURCE_HOST + script)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Not enough free space in /tmp (3000 KB free, 16 MB needed)', result.stderr)
        self.assertNotIn('DOWNLOAD', result.stdout)

    def test_already_at_version_repairs_missing_catalog_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'work'
            work.mkdir()
            (work / 'easywrt-pilot-catalog-1.1.0-r40.apk').write_text('')
            log = Path(tmp) / 'log'
            script = self.fresh_script(str(work), str(log)).replace('theme_current=0', 'theme_current=1')
            result = run_sh(SOURCE_HOST + script)
            self.assertEqual(result.returncode, 0, result.stderr)
            lines = log.read_text().splitlines()
            self.assertTrue(any(line.startswith('DOWNLOAD ') for line in lines))
            self.assertIn(f'APK --no-network add --force-non-repository --allow-untrusted {work}/easywrt-pilot-catalog-1.1.0-r40.apk', lines)
            self.assertFalse(any(line.startswith('SH ') for line in lines))
            self.assertEqual(lines[-1], 'EXTRAS')

    def test_upgrade_from_r28_accepts_core_and_catalog(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp) / 'work'
            work.mkdir()
            log = Path(tmp) / 'log'
            base = '''workdir='@WORK@'
log='@LOG@'
lock='@WORK@/install.lock'
theme_current=0
catalog_current=0
preflight() { pm=apk; }
check_internet() { echo CHECK_INTERNET >> "$log"; }
ensure_bootstrap() { :; }
ensure_core_deps() { :; }
extras() { echo EXTRAS >> "$log"; }
mktemp() { echo "$workdir"; }
download() { echo "DOWNLOAD $1 $2 $3" >> "$log"; : > "$workdir/$1"; }
tar() { :; }
sha256sum() { echo "SHA256 $*" >> "$log"; return 0; }
uci() { case "$*" in '-q get luci.main.mediaurlbase') echo /luci-static/easywrt ;; esac; }
installed() { return 0; }
installed_at() {
    case "$1:$2" in
        "luci-theme-easywrt:1.1.0-r28") return 0 ;;
        "easywrt-pilot-catalog:1.1.0-r28") [ "$missing" != catalog ] ;;
        "luci-theme-easywrt:$version") [ "$theme_current" = 1 ] ;;
        "easywrt-pilot-catalog:$version") [ "$catalog_current" = 1 ] ;;
        *) return 1 ;;
    esac
}
apk() { echo "APK $*" >> "$log"; return 0; }
sh() {
    echo "SH $*" >> "$log"
    case "$*" in *" apply "*) theme_current=1; catalog_current=1 ;; esac
    return 0
}
missing=@MISSING@
install_easywrt
'''
            script = base.replace('@WORK@', str(work)).replace('@LOG@', str(log)).replace('@MISSING@', 'catalog')
            result = run_sh(SOURCE_HOST + script)
            self.assertEqual(result.returncode, 1)
            self.assertIn('Restore the matching easywrt-pilot-catalog before upgrading.', result.stderr)
            self.assertFalse(log.exists() and any(line.startswith('DOWNLOAD ') for line in log.read_text().splitlines()))
            script = base.replace('@WORK@', str(work)).replace('@LOG@', str(log)).replace('@MISSING@', 'none')
            result = run_sh(SOURCE_HOST + script)
            self.assertEqual(result.returncode, 0, result.stderr)
            lines = log.read_text().splitlines()
            self.assertTrue(any(line.startswith('SH ') and '--mode full' in line for line in lines))
            self.assertIn('EXTRAS', lines)


if __name__ == '__main__':
    unittest.main()
