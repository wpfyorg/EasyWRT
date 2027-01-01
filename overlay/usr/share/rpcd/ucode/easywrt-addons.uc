// rpcd ucode plugin: object "easywrt.addons".
//
//   inventory                              -> installed/available add-ons and capabilities (read only)
//   review     { ids, operation? }         -> install/remove preflight (read only, never applies)
//   apply      { ids, operation?, confirm } -> validated detached install/remove job
//   mode_review { mode }                   -> mode transition preflight (read only)
//   mode_apply { mode, confirm }           -> validated detached mode transition job
//   service_state { service }              -> service lifecycle status (read only)
//   service_review { service, action, choice, options } -> lifecycle preflight (read only)
//   service_apply { service, action, choice, options, confirm } -> detached lifecycle job
//   job_status { id }                      -> detached apply/mode/service job progress and result
//   adguard_service_state/review/apply, adguard_job_status -> AdGuard-scoped service RPCs
//   usteer_service_state/review/apply, usteer_job_status   -> uSteer-scoped service RPCs
//   onboarding                             -> saved guided setup progress (read only)
//   onboarding_save { state, ... }         -> save non-secret setup progress
//
// The pilot catalog is signed metadata verified with usign against the trusted
// key before any review or mutation. No caller-supplied paths, commands, URLs
// or package names are accepted.
'use strict';

import { stat, lstat, access, popen, readfile, mkdir, rmdir, unlink, writefile, rename, open, lsdir, chmod } from 'fs';
import { cursor } from 'uci';

const CONFIG_DIR = '/etc/config';
const WWW = '/www/luci-static/resources';
const RPCD = '/usr/share/rpcd';

const APK_PATHS = [ '/usr/bin/apk', '/bin/apk' ];
const OPKG_PATHS = [ '/bin/opkg', '/usr/bin/opkg' ];
const DF_PATHS = [ '/bin/df', '/usr/bin/df' ];
const USIGN_PATHS = [ '/usr/bin/usign', '/bin/usign', '/sbin/usign' ];
const SHA256_PATHS = [ '/sbin/sha256sum', '/usr/bin/sha256sum', '/bin/sha256sum' ];
const UBUS_PATHS = [ '/usr/bin/ubus', '/bin/ubus', '/sbin/ubus' ];
const PYTHON_PATHS = [ '/usr/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3' ];

const CATALOG = '/etc/easywrt/addons-catalog.json';
const CATALOG_SIG = '/etc/easywrt/addons-catalog.json.sig';
const CATALOG_KEY = '/etc/easywrt/addons.pub';
const ADDON_DIR = '/etc/easywrt/addons';
const LOCK_PARENT = '/var/lock';
const LOCK_DIR = LOCK_PARENT + '/easywrt-addons.lock';
const LOCK_OWNER = LOCK_DIR + '/owner';
const OPKG_LOCK = '/var/lock/opkg.lock';
const APK_LOCK = '/lib/apk/db/lock';
const APK_DB = '/lib/apk/db/installed';
const OPKG_DB = '/usr/lib/opkg/status';
const PMC = '/usr/libexec/package-manager-call';
const UPDATE_JOB = '/tmp/easywrt-update/job.json';
const JOB_DIR = '/tmp/easywrt-addons-jobs';
const JOB_HELPER = '/usr/libexec/easywrt-addons-job';
const SPEEDTEST_RUN = '/tmp/cortex-speedtest';
const SPEEDTEST_STATUS = SPEEDTEST_RUN + '/status.json';
const SPEEDTEST_PID = SPEEDTEST_RUN + '/pid';
const SPEEDTEST_PROC = '/proc';
const JOB_PROC = '/proc';
const PROC_LOCKS = '/proc/locks';
const BOARD_JSON = '/etc/board.json';

const OFFLINE_FLAG = '/etc/easywrt/offline';
const STORAGE_PATH = '/overlay';
const TMP_PATH = '/tmp';
const PARENTAL_RUNTIME_DIR = TMP_PATH + '/easywrt-parental';
const PARENTAL_RUNTIME_STATE = PARENTAL_RUNTIME_DIR + '/state.json';
const PARENTAL_REMOVAL_LOCK = PARENTAL_RUNTIME_DIR + '/removal.lock';
const WRITABLE_PATH = '/etc/config';

const FEED_APK = '/etc/apk/repositories';
// OpenWrt 25.x keeps APK feeds here instead.
const FEED_APK_DIR = '/etc/apk/repositories.d';
const FEED_OPKG = '/etc/opkg/distfeeds.conf';
const RPCD_INIT = '/etc/init.d/rpcd';
const HISTORY_HOOK = '/etc/hotplug.d/iface/95-easywrt-history';
const FEATURES = {
	live: { name: 'Live traffic', packages: [ 'ucode-mod-uloop' ] },
	clients: { name: 'Client identification', packages: [ 'ucode-mod-socket', 'ucode-mod-uloop', 'ucode-mod-rtnl', 'ucode-mod-digest' ] },
	activity: { name: 'Traffic activity', packages: [ 'nlbwmon', 'luci-app-nlbwmon' ] },
	sqm: { name: 'Smart Queues', packages: [ 'sqm-scripts' ] },
	autorate: { name: 'Automatic speed', packages: [ 'bash', 'fping', 'sqm-scripts', 'kmod-sched-cake' ] },
	history: { name: 'Traffic history', packages: [ 'luci-app-statistics', 'rrdtool1', 'collectd-mod-interface', 'collectd-mod-rrdtool' ] },
	measurements: { name: 'Internet measurements', packages: [ 'ucode-mod-socket', 'curl' ] },
	cloud: { name: 'Cloud History', packages: [ 'curl' ] },
	channels: { name: 'Channel AI', packages: [ 'ucode-mod-uloop', 'ucode-mod-nl80211' ] },
	protection: { name: 'DNS protection', packages: [ 'ucode-mod-socket' ] },
	protection_pairing: { name: 'Protection account pairing', packages: [ 'python3-light', 'python3-bcrypt', 'coreutils-stat', 'curl' ] },
	vpn: { name: 'VPN server', packages: [ 'luci-proto-wireguard', 'wireguard-tools' ] },
	wifi_qr: { name: 'WiFi QR codes', packages: [ 'luci-lib-uqr' ] },
	wol: { name: 'Wake-on-LAN', packages: [ 'etherwake' ] }
};
const FEATURE_FOR_ADDON = {
	traffic: 'activity', latency: 'measurements', speedtest: 'measurements',
	clientid: 'clients', chanai: 'channels', adguard: 'protection',
	wifi: 'wifi_qr', 'dns-activity': 'blob-activity'
};
function feature_for_addon(id) {
	return FEATURE_FOR_ADDON[id] ?? id;
}
/* Optional OpenWrt packages: shown unticked in the review, never required. */
const OPTIONAL_PACKAGES = {
	clientid: [ { name: 'etherwake', label: 'Wake-on-LAN' } ]
};
const ADGUARD_CONFIG = '/etc/adguardhome/adguardhome.yaml';
const ADGUARD_INIT = '/etc/init.d/adguardhome';
const ADGUARD_BIN = '/usr/bin/AdGuardHome';
const ADGUARD_ACCESS = '/etc/easywrt-protection/access.json';
const ADGUARD_LOCK = '/etc/easywrt-protection/.account-lock';
const OWNERSHIP_STATE = '/etc/easywrt/service-ownership.json';
const TRANSACTION_DIR = '/etc/easywrt/transactions';
const USTEER_CONFIG = '/etc/config/usteer';
const USTEER_INIT = '/etc/init.d/usteer';
const USTEER_BIN = '/usr/sbin/usteer';
const DAWN_CONFIG = '/etc/config/dawn';
const AP_TRUST_DIR = '/etc/easywrt-aps';
const AP_CACHE_DIR = '/tmp/easywrt-aps';

const INSTALL_REASON = 'Signed compatible release metadata is unavailable.';
const NO_MANAGER_REASON = 'No supported package manager was found.';
const KEY_REASON = 'Trusted add-on signing key is unavailable.';
const VERIFY_REASON = 'Add-on signature verification is unavailable.';
const SIGNATURE_REASON = 'The add-on catalog signature is not valid.';
const SIG_MISSING_REASON = 'The add-on catalog signature is missing.';
const CATALOG_INVALID_REASON = 'The signed add-on catalog is invalid.';
const NOT_IN_CATALOG_REASON = 'This add-on is not available in the signed pilot catalog.';
const CATALOG_SCHEMA = 1;
const MAX_META = 131072;
const MAX_SIG = 8192;
const MAX_KEY = 8192;
const MAX_PKG = 20 * 1024 * 1024;
const RECOVERY_PKG = 'luci-theme-easywrt';
const CATALOG_IDS = [ 'speedtest', 'adguard', 'usteer', 'wifi', 'multiap', 'traffic', 'latency', 'clientid', 'chanai', 'dns-activity', 'history', 'analytics', 'cloud', 'storage', 'sqm', 'vpn', 'multiwan', 'notify', 'parental', 'admins' ];
const OPERATIONS = [ 'install', 'remove', 'repair', 'update' ];
const VERSION_RE = /^([0-9]{1,5})\.([0-9]{1,5})\.([0-9]{1,5})-r([0-9]{1,5})$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const ARCH_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DEP_RE = /^[a-z0-9][a-z0-9._+-]{0,63}$/;
const LOCK_GRACE = 10;
const JOB_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const JOB_MAX = 65536;
const STATE_VALUES = [ 'pending', 'in_progress', 'complete', 'skipped' ];
const MODE_VALUES = [ 'single', 'multiap', 'router' ];
const MODE_TITLES = { router: 'Router only', single: 'Single AP', multiap: 'Multi AP' };
const SERVICE_NAMES = [ 'adguard', 'usteer' ];
const SERVICE_ACTIONS = {
	adguard: [ 'install', 'reinstall', 'import', 'connect', 'disconnect', 'remove', 'purge', 'restore', 'setup' ],
	usteer: [ 'install', 'reinstall', 'import', 'connect', 'disconnect', 'remove', 'configure', 'restore' ]
};
const ADGUARD_CHOICES = {
	install: [ 'managed', 'new', 'reinstall', 'import', 'connect' ],
	reinstall: [ 'reinstall', 'managed', 'new' ],
	import: [ 'import', 'manage', 'managed' ],
	connect: [ 'connect', 'read_only', 'read-only' ],
	disconnect: [ 'disconnect' ],
	remove: [ 'remove', 'restore', 'managed' ],
	purge: [ 'purge', 'managed' ],
	restore: [ 'restore' ],
	setup: [ 'setup', 'managed' ]
};
const USTEER_CHOICES = {
	install: [ 'managed', 'reinstall' ],
	reinstall: [ 'reinstall', 'managed' ],
	import: [ 'import', 'manage', 'managed' ],
	connect: [ 'connect', 'read_only', 'read-only' ],
	disconnect: [ 'disconnect' ],
	remove: [ 'remove', 'restore', 'managed' ],
	configure: [ 'configure', 'managed' ],
	restore: [ 'restore' ]
};
const SERVICE_OPTION_KEYS = {
	adguard: {
		purge: [ 'confirm_purge', 'fallback' ],
		remove: [ 'fallback' ],
		restore: [ 'snapshot' ]
	},
	usteer: {
		configure: [ 'network', 'confirm_coordination', 'settings', 'neighbors', 'transitions' ],
		remove: [ 'purge', 'confirm_purge' ]
	}
};
const USTEER_SETTING_RANGES = {
	roam_scan_snr: [ -95, -30 ],
	signal_diff_threshold: [ 0, 30 ],
	roam_trigger_snr: [ -95, -30 ],
	roam_kick_delay: [ 1000, 600000 ],
	min_snr: [ -95, 0 ],
	band_steering_min_snr: [ -95, -30 ],
	band_steering_interval: [ 0, 600000 ]
};
const SNAPSHOT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const LEGACY_IDS = [ 'multiap', 'wifi', 'speedtest', 'adguard', 'usteer' ];
const KNOWN_IDS = [ 'multiap', 'wifi', 'speedtest', 'adguard', 'usteer', 'traffic', 'latency', 'clientid', 'chanai', 'dns-activity', 'history', 'analytics', 'cloud', 'storage', 'sqm', 'vpn', 'multiwan', 'notify', 'parental', 'admins' ];
const OPTIONAL_IDS = [ 'speedtest', 'adguard', 'usteer', 'traffic', 'latency', 'clientid', 'chanai', 'dns-activity', 'history', 'analytics', 'cloud', 'storage', 'sqm', 'vpn', 'multiwan', 'notify', 'parental', 'admins' ];
const REMOVE_LIMIT_REASON = 'Only Speed Test, AdGuard Home and uSteer can be removed here.';

function adguard_base_present() {
	return !!stat(ADGUARD_CONFIG) && (!!access(ADGUARD_INIT, 'x') || !!access(ADGUARD_BIN, 'x'));
}

function adguard_saved_access() {
	let dir = match(ADGUARD_ACCESS, /^(.*)\/[^\/]+$/)?.[1];
	let dst = dir ? lstat(dir) : null;
	if (!dst || dst.type != 'directory' || dst.mode != 0o700 || dst.uid != 0) return false;
	let st = lstat(ADGUARD_ACCESS);
	if (!st || st.type != 'file' || st.mode != 0o600 || st.uid != 0 ||
		st.nlink != 1 || st.size > 8192) return false;
	let data = null;
	try { data = json(readfile(ADGUARD_ACCESS, 8192) ?? ''); } catch (e) { data = null; }
	return type(data) == 'object' && type(data.user) == 'string' && !!data.user &&
		type(data.password) == 'string' && !!data.password;
}

function adguard_authenticated() {
	let yaml = null;
	try { yaml = readfile(ADGUARD_CONFIG, 524288); } catch (e) { yaml = null; }
	if (yaml == null) return false;
	if (!match(yaml, /(^|\n)users:[ \t]*\r?\n[ \t]*-/)) return true;
	return adguard_saved_access();
}

const ADDONS = [
	{
		id: 'multiap',
		name: 'Multi AP',
		summary: 'Manage access points from one controller.',
		pkg: 'easywrt-multiap',
		files: [
			'/etc/init.d/easywrt-aps',
			'/usr/libexec/easywrt-ap-poll',
			'/usr/libexec/easywrt-mesh-recover',
			'/usr/libexec/easywrt-ap-report.uc',
			'/usr/share/easywrt/ap-enroll.sh',
			'/usr/share/easywrt/ap-revoke.sh',
			'/usr/share/luci/menu.d/easywrt-multiap.json',
			RPCD + '/acl.d/easywrt-aps.json',
			RPCD + '/ucode/easywrt-aps.uc',
			WWW + '/cortex/accesspoints.js',
			WWW + '/view/cortex/set/accesspoints.js'
		],
		route: 'admin/settings/accesspoints',
		dependencies: [ 'wifi' ]
	},
	{
		id: 'wifi',
		name: 'Wi-Fi',
		summary: 'Local Wi-Fi settings and guest networks.',
		pkg: 'easywrt-wifi',
		files: [
			'/etc/config/easywrt-wifi',
			'/etc/init.d/easywrt-wifi-schedule',
			'/usr/sbin/easywrt-wifi-schedule',
			'/usr/share/luci/menu.d/easywrt-wifi.json',
			RPCD + '/acl.d/easywrt-wifi.json',
			RPCD + '/ucode/easywrt-wifi.uc',
			'/usr/share/ucode/cortex/wifischedule.uc',
			WWW + '/cortex/radio.js',
			WWW + '/cortex/repeater.js',
			WWW + '/cortex/repeaterui.js',
			WWW + '/cortex/wifiwan.js',
			WWW + '/cortex/wifiwanui.js',
			WWW + '/view/cortex/set/wifi.js'
		],
		route: 'admin/wifi',
		dependencies: []
	},
	{
		id: 'speedtest',
		name: 'Speed Test',
		summary: 'Run internet speed tests and schedule them.',
		pkg: 'easywrt-addon-speedtest',
		files: [
			'/etc/config/cortex-speedtest',
			'/etc/init.d/cortex-speedtest',
			'/usr/sbin/cortex-speedtest',
			RPCD + '/acl.d/cortex-speedtest.json',
			RPCD + '/ucode/cortex-speedtest.uc',
			'/usr/share/ucode/cortex/speedtest.uc',
			WWW + '/cortex/speedtest.js'
		],
		route: 'admin/settings/internet#speedtest',
		dependencies: []
	},
	{
		id: 'adguard',
		name: 'AdGuard Home',
		summary: 'Filter DNS with AdGuard Home.',
		pkg: 'easywrt-addon-adguard',
		files: [
			'/usr/libexec/easywrt-adguard-account',
			'/usr/share/luci/menu.d/easywrt-adguard.json',
			WWW + '/view/cortex/set/protection.js',
			RPCD + '/acl.d/easywrt-protection.json',
			RPCD + '/ucode/easywrt-protection.uc',
			'/usr/share/ucode/cortex/adguard_lifecycle.uc',
			'/usr/share/ucode/cortex/blocking.uc',
			'/usr/share/ucode/cortex/dns_lifecycle.uc'
		],
		route: 'admin/settings/protection',
		dependencies: [],
		setup: function() {
			return adguard_base_present() && adguard_authenticated();
		},
		setupReason: 'AdGuard Home service or configuration not found.'
	},
	{
		id: 'usteer',
		name: 'uSteer',
		summary: 'Coordinate Wi-Fi roaming with uSteer.',
		pkg: 'easywrt-addon-usteer',
		files: [
			'/usr/share/luci/menu.d/easywrt-usteer.json',
			RPCD + '/acl.d/easywrt-profiles.json',
			RPCD + '/ucode/easywrt-usteer.uc',
			'/usr/share/ucode/cortex/usteer_lifecycle.uc',
			WWW + '/cortex/profiles.js',
			WWW + '/cortex/steering-form.css',
			WWW + '/view/cortex/set/profiles.js'
		],
		route: 'admin/settings/profiles',
		dependencies: [ 'wifi' ],
		setup: function() {
			return !!stat(USTEER_CONFIG) && (!!access(USTEER_INIT, 'x') || !!access(USTEER_BIN, 'x'));
		},
		setupReason: 'uSteer service or configuration not found.'
	},
	{
		id: 'traffic',
		name: 'Traffic Analytics',
		summary: 'Track traffic usage by device and service.',
		pkg: 'easywrt-addon-traffic',
		files: [
			WWW + '/cortex/nlbw.js',
			'/etc/init.d/easywrt-nlbwmon-watchdog',
			'/usr/libexec/easywrt-nlbwmon-watchdog',
			'/usr/libexec/easywrt-traffic-persist',
			RPCD + '/acl.d/easywrt-traffic.json'
		],
		route: 'admin/insights',
		dependencies: []
	},
	{
		id: 'latency',
		name: 'Internet Quality',
		summary: 'Monitor latency and connection quality.',
		pkg: 'easywrt-addon-latency',
		files: [
			'/etc/config/cortex-latency',
			'/etc/init.d/cortex-latency',
			'/usr/sbin/cortex-latency',
			RPCD + '/acl.d/cortex-latency.json',
			RPCD + '/ucode/cortex-latency.uc',
			'/usr/share/ucode/cortex/latency.uc',
			WWW + '/cortex/latency.js'
		],
		route: 'admin/settings/internet#latency',
		dependencies: []
	},
	{
		id: 'clientid',
		name: 'Device Identification',
		summary: 'Identify devices and keep client history.',
		pkg: 'easywrt-addon-clientid',
		files: [
			'/etc/init.d/cortex-clientid',
			'/usr/sbin/cortex-clientid',
			RPCD + '/acl.d/cortex-clientid.json',
			RPCD + '/ucode/cortex-clientid.uc',
			'/usr/share/ucode/cortex/clientid/classify.uc',
			'/usr/share/ucode/cortex/clientid/dhcp.uc',
			'/usr/share/ucode/cortex/clientid/dns.uc',
			'/usr/share/ucode/cortex/clientid/fingerprint.uc',
			'/usr/share/ucode/cortex/clientid/history.uc',
			'/usr/share/ucode/cortex/clientid/mdns.uc',
			'/usr/share/ucode/cortex/clientid/oui.uc',
			'/usr/share/ucode/cortex/clientid/override.uc',
			'/usr/share/ucode/cortex/clientid/state.uc',
			'/usr/share/ucode/cortex/clientid/wire.uc'
		],
		route: 'admin/clients',
		dependencies: []
	},
	{
		id: 'chanai',
		name: 'Channel AI',
		summary: 'Scan channels and plan Wi-Fi channel changes.',
		pkg: 'easywrt-addon-chanai',
		files: [
			'/etc/config/cortex-chanai',
			'/etc/init.d/cortex-chanai',
			'/usr/sbin/cortex-chanai',
			RPCD + '/acl.d/cortex-chanai.json',
			RPCD + '/ucode/cortex-chanai.uc',
			'/usr/share/ucode/cortex/chanai.uc',
			'/usr/share/ucode/cortex/chanai/engine.uc',
			'/usr/share/ucode/cortex/chanai/sys.uc',
			WWW + '/cortex/chanai.js',
			WWW + '/cortex/chanai.css',
			WWW + '/view/cortex/set/chanai.js',
			'/usr/share/luci/menu.d/easywrt-chanai.json'
		],
		route: 'admin/wifi/chanai',
		dependencies: [ 'wifi' ]
	},
	{
		id: 'dns-activity',
		name: 'DNS Activity',
		summary: 'Collect DNS queries from dnsmasq or AdGuard Home.',
		pkg: 'easywrt-addon-dns-activity',
		files: [
			'/etc/init.d/easywrt-activity',
			'/usr/libexec/easywrt-activity.uc',
			'/usr/libexec/easywrt-adguard.uc',
			'/usr/libexec/easywrt-dns-control',
			'/usr/share/easywrt/activity.json',
			'/usr/share/easywrt/activity-notices.txt',
			RPCD + '/acl.d/easywrt-activity.json',
			RPCD + '/ucode/easywrt-activity.uc',
			WWW + '/cortex/activity.js',
			WWW + '/view/cortex/set/activity.js',
			'/usr/share/luci/menu.d/easywrt-dns-activity.json'
		],
		route: 'admin/settings/activity',
		dependencies: []
	},
	{
		id: 'history',
		name: 'Traffic History',
		summary: 'Show historical throughput from existing RRD files.',
		pkg: 'easywrt-addon-history',
		files: [
			WWW + '/cortex/history.js',
			RPCD + '/acl.d/easywrt-history.json'
		],
		/* its charts are on the dashboard */
		route: 'admin/dashboard',
		dependencies: []
	},
	{
		id: 'analytics',
		name: 'Network Analytics',
		summary: 'Keep local event history and traffic by region.',
		pkg: 'easywrt-addon-analytics',
		files: [
			RPCD + '/ucode/easywrt-analytics.uc',
			RPCD + '/acl.d/easywrt-analytics.json',
			'/usr/share/ucode/cortex/eventhistory.uc',
			'/usr/share/ucode/cortex/regional.uc',
			'/usr/share/ucode/cortex/geoip.uc',
			'/usr/share/ucode/cortex/analyticsstore.uc',
			'/usr/libexec/easywrt-analytics.uc',
			'/etc/init.d/easywrt-analytics',
			WWW + '/cortex/regions.js',
			WWW + '/cortex/regions.css',
			WWW + '/cortex/regionmap.js'
		],
		route: 'admin/insights',
		dependencies: []
	},
	{
		id: 'cloud',
		name: 'Cloud History',
		summary: 'Upload optional history to Cloudflare.',
		pkg: 'easywrt-addon-cloud',
		files: [
			'/etc/init.d/easywrt-cloud',
			'/usr/libexec/easywrt-cloud.uc',
			'/usr/share/ucode/cortex/cloud.uc',
			'/usr/share/ucode/cortex/sync.uc',
			WWW + '/cortex/cloud.js',
			RPCD + '/ucode/easywrt-cloud.uc',
			RPCD + '/acl.d/easywrt-cloud.json'
		],
		route: 'admin/settings/storage',
		dependencies: [ 'storage' ]
	},
	{
		id: 'storage',
		name: 'Log Storage',
		summary: 'Choose storage and prepare USB drives.',
		pkg: 'easywrt-addon-storage',
		files: [
			'/usr/libexec/easywrt-storage.uc',
			'/usr/libexec/easywrt-usb-prepare',
			RPCD + '/ucode/easywrt-storage.uc',
			RPCD + '/acl.d/easywrt-storage.json',
			'/usr/share/ucode/cortex/storage.uc',
			'/usr/share/ucode/cortex/usb.uc',
			'/usr/share/ucode/cortex/prepare.uc',
			WWW + '/cortex/storage.js',
			WWW + '/cortex/storage.css',
			WWW + '/view/cortex/set/storage.js',
			'/usr/share/luci/menu.d/easywrt-storage.json'
		],
		route: 'admin/settings/storage',
		dependencies: []
	},
	{
		id: 'sqm',
		name: 'Smart Queue',
		summary: 'Configure Smart Queue settings for the WAN.',
		pkg: 'easywrt-addon-sqm',
		files: [
			WWW + '/cortex/sqm.js',
			RPCD + '/acl.d/easywrt-sqm.json',
			RPCD + '/ucode/easywrt-sqm.uc',
			RPCD + '/acl.d/easywrt-autorate.json',
			RPCD + '/ucode/easywrt-autorate.uc',
			'/usr/share/ucode/cortex/sqm.uc',
			'/usr/share/ucode/cortex/sqm_autorate.uc',
			'/usr/share/ucode/cortex/sqm_job.uc',
			'/usr/share/ucode/cortex/autorate_scan.uc',
			'/etc/init.d/easywrt-cake-autorate',
			'/etc/hotplug.d/iface/99-easywrt-cake-autorate',
			'/usr/libexec/easywrt-cake-autorate',
			'/usr/libexec/easywrt-autorate-rpc',
			'/usr/lib/easywrt-cake-autorate/LICENCE.md',
			'/usr/lib/easywrt-cake-autorate/README.easywrt.md',
			'/usr/lib/easywrt-cake-autorate/cake-autorate.sh',
			'/usr/lib/easywrt-cake-autorate/defaults.sh',
			'/usr/lib/easywrt-cake-autorate/lib.sh',
			'/etc/config/easywrt-autorate'
		],
		route: 'admin/settings/internet',
		dependencies: []
	},
	{
		id: 'parental',
		name: 'Parental controls',
		summary: 'Pause access and set weekly schedules for a network or device.',
		pkg: 'easywrt-addon-parental',
		files: [
			'/etc/init.d/easywrt-parental',
			'/usr/libexec/easywrt-parental',
			'/usr/share/ucode/cortex/parental.uc',
			'/usr/share/ucode/cortex/parental_adguard.uc',
			RPCD + '/ucode/easywrt-parental.uc',
			RPCD + '/acl.d/easywrt-parental.json',
			'/usr/share/luci/menu.d/easywrt-parental.json',
			WWW + '/view/cortex/set/parental.js'
		],
		route: 'admin/settings/parental',
		dependencies: []
	},
	{
		id: 'vpn',
		name: 'VPN Server',
		summary: 'Connect to your network from anywhere with WireGuard.',
		pkg: 'easywrt-addon-vpn',
		files: [
			'/usr/share/luci/menu.d/easywrt-vpn.json',
			RPCD + '/acl.d/easywrt-vpn.json',
			WWW + '/cortex/wg.js',
			WWW + '/view/cortex/set/vpn.js'
		],
		route: 'admin/settings/vpn',
		dependencies: []
	},
	{
		id: 'multiwan',
		name: 'WAN Failover',
		summary: 'Monitor multiple IPv4 WAN links with health probes and automatic failover.',
		pkg: 'easywrt-addon-multiwan',
		files: [
			'/etc/config/cortex-multiwan',
			'/etc/init.d/cortex-multiwan',
			'/usr/sbin/cortex-multiwan',
			RPCD + '/acl.d/cortex-multiwan.json',
			RPCD + '/ucode/cortex-multiwan.uc',
			'/usr/share/ucode/cortex/multiwan.uc',
			WWW + '/cortex/multiwan.js'
		],
		route: 'admin/settings/internet#multiwan',
		dependencies: []
	},
	{
		id: 'notify',
		name: 'Notifications',
		summary: 'Send router events to a webhook.',
		pkg: 'easywrt-addon-notify',
		files: [
			'/etc/config/easywrt-notify',
			'/etc/init.d/easywrt-notify',
			'/usr/sbin/easywrt-notify',
			RPCD + '/acl.d/easywrt-notify.json',
			RPCD + '/ucode/easywrt-notify.uc',
			'/usr/share/ucode/cortex/notify.uc',
			WWW + '/view/cortex/set/notify.js',
			'/usr/share/luci/menu.d/easywrt-notify.json'
		],
		route: 'admin/settings/notify',
		dependencies: []
	},
	{
		id: 'admins',
		name: 'Admins',
		summary: 'Manage administrator accounts, roles, and active sessions.',
		pkg: 'easywrt-addon-admins',
		files: [
			'/etc/config/easywrt-admins',
			'/usr/share/luci/menu.d/easywrt-admins.json',
			RPCD + '/acl.d/easywrt-admins.json',
			RPCD + '/ucode/easywrt-admins.uc',
			'/usr/share/ucode/cortex/admins.uc',
			WWW + '/view/cortex/admins.js'
		],
		route: 'admin/admins',
		dependencies: []
	}
];

function find_tool(paths) {
	for (let p in paths)
		if (access(p, 'x')) return p;
	return null;
}

function sh(cmd) {
	let p = popen(cmd, 'r');
	if (!p) return { rc: -1, out: '' };
	let out = p.read('all') ?? '';
	let rc = p.close();
	return { rc: type(rc) == 'int' ? rc : -1, out: out };
}

function pid() {
	let p = split(trim(readfile('/proc/self/stat') ?? '0'), ' ')[0];
	if (p && p != '0') return p;
	let r = sh('echo $PPID');
	let q = trim(r.out);
	return match(q, /^[0-9]+$/) ? q : '0';
}

function sqm_config_lock() {
	let f = null;
	try { f = open(CONFIG_DIR, 'r'); } catch (e) { f = null; }
	if (!f) return null;
	let ok = false;
	try { ok = f.lock('xn'); } catch (e) { ok = false; }
	if (!ok) { f.close(); return null; }
	return f;
}

function parse_version(value) {
	if (type(value) != 'string') return null;
	let v = trim(value);
	return match(v, /^[A-Za-z0-9._+~:-]{1,64}$/) ? v : null;
}

function version_parts(value) {
	if (type(value) != 'string') return null;
	let m = match(trim(value), VERSION_RE);
	if (!m) return null;
	return [ +m[1], +m[2], +m[3], +m[4] ];
}

function compare_versions(a, b) {
	let x = version_parts(a), y = version_parts(b);
	if (!x || !y) return null;
	for (let i = 0; i < 4; i++) {
		if (x[i] != y[i]) return x[i] < y[i] ? -1 : 1;
	}
	return 0;
}

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
}

function read_parental_runtime() {
	let dir = lstat(PARENTAL_RUNTIME_DIR), st = lstat(PARENTAL_RUNTIME_STATE);
	if (!dir || dir.type != 'directory' || (dir.mode & 0o077) != 0) return null;
	if (!st || st.type != 'file' || st.nlink != 1 || st.size <= 0 || st.size > 8192 ||
		(st.mode & 0o077) != 0 || st.uid != dir.uid) return null;
	try { return readfile(PARENTAL_RUNTIME_STATE, 8192); } catch (e) { return null; }
}

function restore_parental_runtime(raw) {
	if (raw == null) return true;
	let dir = lstat(PARENTAL_RUNTIME_DIR);
	if (!dir) {
		if (!mkdir(PARENTAL_RUNTIME_DIR, 0o700)) return false;
		dir = lstat(PARENTAL_RUNTIME_DIR);
	}
	if (!dir || dir.type != 'directory') return false;
	let tmp = PARENTAL_RUNTIME_STATE + '.restore.' + pid();
	unlink(tmp);
	let f = open(tmp, 'wx', 0o600);
	if (!f) return false;
	let ok = f.write(raw) == length(raw);
	f.close();
	if (!ok || !chmod(tmp, 0o600) || !rename(tmp, PARENTAL_RUNTIME_STATE)) {
		unlink(tmp);
		return false;
	}
	return true;
}

function begin_parental_removal() {
	let st = lstat(PARENTAL_RUNTIME_DIR);
	if (!st) {
		if (!mkdir(PARENTAL_RUNTIME_DIR, 0o700) || !chmod(PARENTAL_RUNTIME_DIR, 0o700)) return { ok: false };
		st = lstat(PARENTAL_RUNTIME_DIR);
	}
	if (!st || st.type != 'directory') return { ok: false };
	let rl = null;
	try { rl = open(PARENTAL_RUNTIME_DIR, 'r'); } catch (e) { rl = null; }
	if (!rl) return { ok: false };
	let rlocked = false;
	try { rlocked = rl.lock('x'); } catch (e) { rlocked = false; }
	if (!rlocked) { rl.close(); return { ok: false }; }
	let f = null;
	if (!lstat(PARENTAL_REMOVAL_LOCK))
		f = open(PARENTAL_REMOVAL_LOCK, 'wx', 0o600);
	if (!f) {
		try { f = open(PARENTAL_REMOVAL_LOCK, 'r'); } catch (e) { f = null; }
	}
	let flocked = false;
	if (f) {
		try { flocked = f.lock('xn'); } catch (e) { flocked = false; }
	}
	if (!flocked) {
		if (f) f.close();
		rl.close();
		return { ok: false };
	}
	let runtime = read_parental_runtime();
	rl.close();
	return { ok: true, lock: f, runtime: runtime };
}

function addon_def(id) {
	for (let def in ADDONS)
		if (def.id == id) return def;
	return null;
}

function valid_version(value) {
	return type(value) == 'string' && match(value, VERSION_RE) != null;
}

function expected_package_file(pkg, version, kind) {
	return kind == 'apk'
		? pkg + '-' + version + '.apk'
		: pkg + '_' + version + '_all.ipk';
}

function valid_format_entry(raw, pkg, version, kind) {
	if (type(raw) != 'object') return null;
	if (type(raw.file) != 'string' || raw.file != expected_package_file(pkg, version, kind)) return null;
	if (type(raw.sha256) != 'string' || !match(raw.sha256, SHA_RE)) return null;
	let size = raw.size;
	if ((type(size) != 'int' && type(size) != 'double') || !(size > 0 && size <= MAX_PKG) || size != int(size)) return null;
	if (type(raw.arch) != 'string' || !match(raw.arch, ARCH_RE)) return null;
	return { file: raw.file, sha256: raw.sha256, size: +size, arch: raw.arch };
}

function valid_package_entry(raw, def) {
	if (type(raw) != 'object') return null;
	if (raw.package != def.pkg) return null;
	if (!valid_version(raw.version)) return null;
	if (type(raw.depends) != 'array') return null;
	let depends = [];
	for (let dep in raw.depends) {
		if (type(dep) != 'string' || !match(dep, DEP_RE)) return null;
		if (index(depends, dep) < 0) push(depends, dep);
	}
	let apk = null, ipk = null;
	if (raw.apk != null) {
		apk = valid_format_entry(raw.apk, def.pkg, raw.version, 'apk');
		if (!apk) return null;
	}
	if (raw.ipk != null) {
		ipk = valid_format_entry(raw.ipk, def.pkg, raw.version, 'ipk');
		if (!ipk) return null;
	}
	if (!apk && !ipk) return null;
	return { package: def.pkg, version: raw.version, depends: depends, apk: apk, ipk: ipk };
}

function valid_recovery_entry(raw, core) {
	if (type(raw) != 'object' || raw.package != RECOVERY_PKG) return null;
	let apk = null, ipk = null;
	if (raw.apk != null) {
		apk = valid_format_entry(raw.apk, RECOVERY_PKG, core, 'apk');
		if (!apk) return null;
	}
	if (raw.ipk != null) {
		ipk = valid_format_entry(raw.ipk, RECOVERY_PKG, core, 'ipk');
		if (!ipk) return null;
	}
	if (!apk && !ipk) return null;
	return { package: RECOVERY_PKG, apk: apk, ipk: ipk };
}

function validate_catalog(raw) {
	if (type(raw) != 'object') return null;
	if (type(raw.schema) != 'int' || raw.schema != CATALOG_SCHEMA) return null;
	if (!valid_version(raw.core)) return null;
	if (type(raw.packages) != 'object') return null;
	let packages = {};
	for (let id in keys(raw.packages)) {
		if (index(CATALOG_IDS, id) < 0) return null;
		let def = addon_def(id);
		if (!def) return null;
		let entry = valid_package_entry(raw.packages[id], def);
		if (!entry) return null;
		packages[id] = entry;
	}
	let recovery = valid_recovery_entry(raw.recovery, raw.core);
	if (!recovery) return null;
	return { schema: CATALOG_SCHEMA, core: raw.core, packages: packages, recovery: recovery };
}

function sha256_file(path) {
	let tool = find_tool(SHA256_PATHS);
	if (!tool) return null;
	let r = sh(tool + ' ' + shq(path) + ' 2>/dev/null');
	if (r.rc != 0) return null;
	let token = split(trim(r.out), /\s+/)[0];
	return token && match(token, SHA_RE) ? token : null;
}

function stat_key(st) {
	return st ? st.inode + ':' + st.size + ':' + st.mtime + ':' + st.ctime : '-';
}

let __catalog_cache = null;
function load_catalog() {
	let meta = lstat(CATALOG);
	if (!meta || meta.type != 'file' || meta.size <= 0 || meta.size > MAX_META)
		return { ok: false, reason: INSTALL_REASON, code: 'catalog' };
	let sig = lstat(CATALOG_SIG);
	if (!sig || sig.type != 'file' || sig.size <= 0 || sig.size > MAX_SIG)
		return { ok: false, reason: SIG_MISSING_REASON, code: 'signature_missing' };
	let key = lstat(CATALOG_KEY);
	if (!key || key.type != 'file' || key.size <= 0 || key.size > MAX_KEY)
		return { ok: false, reason: KEY_REASON, code: 'key' };
	let ckey = stat_key(meta) + '|' + stat_key(sig) + '|' + stat_key(key);
	let now = time();
	if (__catalog_cache && __catalog_cache.key == ckey && meta.mtime < now && sig.mtime < now && key.mtime < now)
		return __catalog_cache.val;
	let usign = find_tool(USIGN_PATHS);
	if (!usign) return { ok: false, reason: VERIFY_REASON, code: 'usign' };
	let v = sh(usign + ' -V -m ' + shq(CATALOG) + ' -p ' + shq(CATALOG_KEY) + ' -x ' + shq(CATALOG_SIG) + ' >/dev/null 2>&1');
	if (v.rc != 0) return { ok: false, reason: SIGNATURE_REASON, code: 'signature' };
	let raw = null;
	try { raw = json(readfile(CATALOG) ?? ''); } catch (e) { raw = null; }
	let doc = validate_catalog(raw);
	if (!doc) return { ok: false, reason: CATALOG_INVALID_REASON, code: 'metadata' };
	let val = { ok: true, reason: null, code: null, doc: doc };
	__catalog_cache = { key: ckey, val: val };
	return val;
}

function verify_artifact(entry) {
	if (!entry) return { ok: false, code: 'format' };
	let path = ADDON_DIR + '/' + entry.file;
	let st = lstat(path);
	if (!st || st.type != 'file') return { ok: false, code: 'missing', path: path };
	if (st.size != entry.size) return { ok: false, code: 'size', path: path };
	let hash = sha256_file(path);
	if (!hash) return { ok: false, code: 'hash', path: path };
	if (hash != entry.sha256) return { ok: false, code: 'digest', path: path };
	return { ok: true, path: path };
}

function speedtest_pid_alive(pid) {
	if (!(pid > 0)) return false;
	let cmd = null;
	try { cmd = readfile(SPEEDTEST_PROC + '/' + pid + '/cmdline'); } catch (e) { cmd = null; }
	return cmd != null && index(cmd, 'cortex-speedtest') >= 0;
}

function speedtest_active() {
	let s = null;
	try { s = json(readfile(SPEEDTEST_STATUS) ?? ''); } catch (e) { s = null; }
	let pid = 0;
	try { pid = +(trim(readfile(SPEEDTEST_PID) ?? '0')); } catch (e) { pid = 0; }
	if (type(s) == 'object' && s.state == 'running') {
		if (speedtest_pid_alive(pid)) return true;
		// A just-started test may not have written its pid yet.
		if (!(pid > 0) && (type(s.updated) == 'int' || type(s.updated) == 'double') &&
			time() - s.updated < 15) return true;
		return false;
	}
	return speedtest_pid_alive(pid);
}

function lock_pid_alive(pid) {
	// Without /proc we cannot verify a process, so never treat its lock as stale.
	if (!stat('/proc')) return true;
	return pid > 0 && !!stat('/proc/' + pid + '/stat');
}

function updater_pid_alive(pid) {
	return pid > 0 && !!stat('/proc/' + pid + '/stat');
}

function job_pid_alive(pid) {
	if (!(pid > 0)) return false;
	if (!stat(JOB_PROC)) return true;
	return !!stat(JOB_PROC + '/' + pid + '/stat');
}

function update_job_state() {
	if (!stat(UPDATE_JOB)) return null;
	let job = null;
	try { job = json(readfile(UPDATE_JOB) ?? ''); } catch (e) { job = null; }
	if (type(job) != 'object') return { busy: true, job: null };
	if (job.done === true) return { busy: false, job: job };
	if (job.pid) {
		if (!updater_pid_alive(+job.pid)) return { busy: false, job: job, stopped: true };
		return { busy: true, job: job };
	}
	let t = job.t0;
	if (t == null) {
		let st = stat(UPDATE_JOB);
		t = (st && st.mtime != null) ? st.mtime : 0;
	}
	if (time() - t > LOCK_GRACE) return { busy: false, job: job, stopped: true };
	return { busy: true, job: job };
}

function update_busy() {
	let st = update_job_state();
	return st != null && st.busy;
}

function proc_locks_busy(path) {
	let st = stat(path);
	if (!st || !st.inode) return false;
	let raw = null;
	try { raw = readfile(PROC_LOCKS, 262144); } catch (e) { raw = null; }
	if (raw == null) return false;
	let inode = '' + st.inode;
	let dev = st.dev ?? {};
	for (let line in split(raw, '\n')) {
		let cols = split(trim(line), /\s+/);
		if (length(cols) < 6) continue;
		let kind = cols[1], token = cols[5];
		if (kind == '->') { kind = cols[2]; token = cols[6]; }
		if (index([ 'POSIX', 'FLOCK', 'OFDLCK' ], kind) < 0) continue;
		let parts = split(token, ':');
		if (length(parts) != 3 || parts[2] != inode) continue;
		if (dev.major != null && dev.minor != null) {
			if (!match(parts[0], /^[0-9a-fA-F]+$/) || !match(parts[1], /^[0-9a-fA-F]+$/)) continue;
			if (int(parts[0], 16) != dev.major || int(parts[1], 16) != dev.minor) continue;
		}
		return true;
	}
	return false;
}

function lockf_probe_busy(path) {
	// Non-Linux hosts have no /proc/locks; probe POSIX locks with python3 if present.
	let py = find_tool(PYTHON_PATHS);
	if (!py) return false;
	let script = "import fcntl,os,sys\n"
		+ "try:\n fd=os.open(sys.argv[1],os.O_RDWR)\n"
		+ "except OSError:\n print('unknown'); sys.exit(0)\n"
		+ "try:\n fcntl.lockf(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)\n"
		+ "except OSError:\n os.close(fd); print('busy'); sys.exit(0)\n"
		+ "fcntl.lockf(fd,fcntl.LOCK_UN); os.close(fd); print('free')\n";
	let r = sh(shq(py) + ' -c ' + shq(script) + ' ' + shq(path) + ' 2>/dev/null');
	let out = trim(r.out);
	if (out == 'free') return false;
	return true;
}

function native_lock_busy(path) {
	let st = lstat(path);
	if (!st) return false;
	if (st.type != 'file') return true;
	let f = null;
	try { f = open(path, 'r'); } catch (e) { return true; }
	if (!f) return true;
	let acquired = false;
	try { acquired = f.lock('xn'); } catch (e) { acquired = false; }
	f.close();
	if (!acquired) return true;
	if (proc_locks_busy(path)) return true;
	if (!stat('/proc') && lockf_probe_busy(path)) return true;
	return false;
}

function manager_busy() {
	return native_lock_busy(OPKG_LOCK) || native_lock_busy(APK_LOCK);
}

function lock_owner_at(path) {
	try { return trim(readfile(path + '/owner') ?? ''); } catch (e) { return ''; }
}

function lock_owner() {
	return lock_owner_at(LOCK_DIR);
}

function lock_stale() {
	let st = lstat(LOCK_DIR);
	if (!st) return false;
	let now = time();
	let owner = lock_owner();
	if (owner === '') {
		// Crash between mkdir and writing the owner, or between unlink and rmdir.
		return st.mtime != null && now - st.mtime > LOCK_GRACE;
	}
	let m = match(owner, /^addon:([0-9]+):([a-z0-9-]{1,64})$/);
	if (m) {
		let owner_pid = int(m[1], 10), id = m[2];
		if (!lock_pid_alive(owner_pid)) return true;
		let job = null;
		let jpath = JOB_DIR + '/' + id + '.json';
		let jst = lstat(jpath);
		if (jst && jst.type == 'file' && jst.size > 0 && jst.size <= JOB_MAX) {
			try {
				let raw = readfile(jpath, JOB_MAX);
				let doc = json(raw ?? '');
				if (type(doc) == 'object' && doc.id == id) job = doc;
			} catch (e) { job = null; }
		}
		if (!job) {
			// A foreign live add-on lock, or a token written just before the job record.
			let ost = lstat(LOCK_OWNER);
			let t = (ost && ost.mtime != null) ? ost.mtime : st.mtime;
			return t != null && now - t > LOCK_GRACE;
		}
		if (job.done === true) return true;
		if (job.pid) return !job_pid_alive(+job.pid);
		let t = job.t0;
		if (t == null) {
			let jst = lstat(job_path(id));
			t = (jst && jst.mtime != null) ? jst.mtime : 0;
		}
		return now - t > LOCK_GRACE;
	}
	m = match(owner, /^addon:([0-9]+):/);
	if (m) return !lock_pid_alive(int(m[1], 10));
	m = match(owner, /^job:([a-z0-9-]{1,64})$/);
	if (m) {
		let id = m[1], job = null;
		try { job = json(readfile(UPDATE_JOB) ?? ''); } catch (e) { job = null; }
		if (type(job) != 'object' || job.id != id) {
			// Token written before job.json exists, or a previous job file.
			let ost = lstat(LOCK_OWNER);
			let t = (ost && ost.mtime != null) ? ost.mtime : st.mtime;
			return t != null && now - t > LOCK_GRACE;
		}
		if (job.done === true) return true;
		if (job.pid) return !updater_pid_alive(+job.pid);
		let t = job.t0;
		if (t == null) {
			let jst = stat(UPDATE_JOB);
			t = (jst && jst.mtime != null) ? jst.mtime : 0;
		}
		return now - t > LOCK_GRACE;
	}
	return false;
}

function lock_acquire_raw(token) {
	if (!mkdir(LOCK_DIR, 0o700)) return false;
	let n = writefile(LOCK_OWNER, token);
	if (n == null || n != length(token)) {
		unlink(LOCK_OWNER);
		rmdir(LOCK_DIR);
		return false;
	}
	return true;
}

function lock_with_guard(fn) {
	let f = null;
	try { f = open(LOCK_DIR + '.guard', 'a'); } catch (e) { return false; }
	if (!f) return false;
	let locked = false;
	try { locked = f.lock('x'); } catch (e) { locked = false; }
	if (!locked) { f.close(); return false; }
	let r = false;
	try { r = fn(); } catch (e) { r = false; }
	f.close();
	return r;
}

function lock_acquire(token) {
	return lock_with_guard(() => lock_acquire_raw(token));
}

function lock_handoff(old_token, new_token) {
	return lock_with_guard(() => {
		if (lock_owner() != old_token) return false;
		let n = writefile(LOCK_OWNER, new_token);
		return n != null && n == length(new_token);
	});
}

function lock_release(token) {
	// The guard is only held briefly; retry so a contended release cannot
	// strand a lock owned by this live process.
	for (let attempt = 0; attempt < 300; attempt++) {
		if (lock_owner() != token) return false;
		if (lock_with_guard(() => {
			if (lock_owner() != token) return false;
			unlink(LOCK_OWNER);
			return !!rmdir(LOCK_DIR);
		})) return true;
		if (lock_owner() != token) return false;
		sleep(10);
	}
	return false;
}

function lock_remove_stale_raw() {
	if (!lock_stale()) return false;
	let owner = lock_owner();
	let pid = split(trim(readfile('/proc/self/stat') ?? '0'), ' ')[0];
	let aside = LOCK_DIR + '.stale.' + pid + '.' + time();
	if (!rename(LOCK_DIR, aside)) return false;
	let moved = lock_owner_at(aside);
	if (moved != owner) {
		if (!stat(LOCK_DIR)) rename(aside, LOCK_DIR);
		return false;
	}
	if (moved !== '') unlink(aside + '/owner');
	rmdir(aside);
	return true;
}

function lock_acquire_or_recover(token) {
	return lock_with_guard(() => {
		if (lock_acquire_raw(token)) return true;
		if (lock_remove_stale_raw() && lock_acquire_raw(token)) return true;
		return false;
	});
}

function lock_recover_stale() {
	if (!stat(LOCK_DIR) || !lock_stale()) return false;
	return lock_with_guard(() => lock_remove_stale_raw());
}

function operation_busy() {
	if (!stat(LOCK_DIR)) return false;
	if (!lock_stale()) return true;
	lock_recover_stale();
	return !!stat(LOCK_DIR);
}

function manager() {
	let apk = find_tool(APK_PATHS);
	if (apk) return { kind: 'apk', path: apk };
	let opkg = find_tool(OPKG_PATHS);
	if (opkg) return { kind: 'opkg', path: opkg };
	return null;
}

function apk_package(path, pkg) {
	let r = sh(path + ' info -e ' + pkg + ' 2>/dev/null');
	if (r.rc != 0) return { installed: false, version: null };
	let prefix = pkg + '-';
	let read = (cmd) => {
		let o = sh(path + cmd + pkg + ' 2>/dev/null');
		if (o.rc != 0) return null;
		for (let raw in split(o.out, '\n')) {
			let line = trim(replace(raw, /\r$/, ''));
			if (!line || substr(line, 0, length(prefix)) != prefix) continue;
			let v = parse_version(split(trim(substr(line, length(prefix))), /\s+/)[0]);
			if (v) return v;
		}
		return null;
	};
	/* `list -I` reads the local database only; `info -v` (apk-tools 2 style) also
	   refreshes the feed indexes, which takes a second per call with an
	   unreachable or untrusted feed and made the inventory take ~20 s */
	return { installed: true, version: read(' list -I ') ?? read(' info -v ') };
}

function opkg_package(path, pkg) {
	let r = sh(path + ' status ' + pkg + ' 2>/dev/null');
	if (!r.out) return { installed: false, version: null };
	let in_pkg = false, installed = false, version = null;
	for (let raw in split(r.out, '\n')) {
		let line = replace(raw, /\r$/, '');
		let m = match(line, /^Package:\s*([^ \t]+)\s*$/);
		if (m) { in_pkg = m[1] == pkg; continue; }
		if (!in_pkg) continue;
		let s = match(line, /^Status:\s*(.*)$/);
		if (s && match(trim(s[1]), /(^|\s)installed(\s|$)/)) installed = true;
		let v = match(line, /^Version:\s*([^ \t]+)\s*$/);
		if (v) version = parse_version(v[1]);
	}
	return { installed: installed, version: installed ? version : null };
}

function parse_installed_text(out) {
	let map = {};
	let pkg = null, ver = null;
	for (let line in split(out ?? '', '\n')) {
		let m = match(line, /^Package:\s*(\S+)\s*$/);
		if (m) { pkg = m[1]; ver = null; continue; }
		if (pkg && match(line, /^\s*$/)) {
			if (ver != null) map[pkg] = parse_version(ver) ?? '';
			pkg = null; ver = null; continue;
		}
		if (pkg) {
			let v = match(line, /^Version:\s*(\S+)/);
			if (v) ver = trim(v[1]);
		}
	}
	if (pkg && ver != null) map[pkg] = parse_version(ver) ?? '';
	if (length(keys(map))) return map;
	for (let line in split(out ?? '', '\n')) {
		let m = match(trim(line), /^(\S+)\s+-\s+(\S+)$/);
		if (m) map[m[1]] = parse_version(m[2]) ?? '';
	}
	return length(keys(map)) ? map : null;
}

let __installed_cache = null;
function installed_pkg_map(mgr) {
	if (!mgr) return null;
	let db = mgr.kind == 'apk' ? APK_DB : OPKG_DB;
	let st = stat(db);
	if (!st) return null;
	let key = mgr.kind + ':' + stat_key(st);
	if (__installed_cache && __installed_cache.key == key) return __installed_cache.map;
	let r = sh(PMC + ' list-installed 2>/dev/null');
	let map = null;
	if (r.rc == 0) {
		let txt = trim(r.out ?? '');
		if (substr(txt, 0, 1) == '[') {
			try {
				let list = json(txt);
				if (type(list) == 'array') {
					map = {};
					for (let x in list)
						if (type(x) == 'object' && type(x.name) == 'string' && x.name != '')
							map[x.name] = parse_version(x.version ?? '') ?? '';
				}
			} catch (e) { map = null; }
		} else if (txt != '') {
			map = parse_installed_text(r.out);
		}
	}
	if (!map && mgr.kind == 'opkg') {
		let o = sh(mgr.path + ' list-installed 2>/dev/null');
		if (o.rc == 0) map = parse_installed_text(o.out);
	}
	if (!map || (length(keys(map)) == 0 && st.size > 0)) return null;
	__installed_cache = { key: key, map: map };
	return map;
}

function package_state(mgr, pkg) {
	if (!mgr || !pkg) return { installed: false, version: null };
	// Reading opkg status can unlink a lock file held by another process.
	if (manager_busy()) return { installed: false, version: null, unknown: true };
	try {
		let map = installed_pkg_map(mgr);
		if (map) {
			let v = map[pkg];
			return v != null ? { installed: true, version: parse_version(v) } : { installed: false, version: null };
		}
		return mgr.kind == 'apk' ? apk_package(mgr.path, pkg) : opkg_package(mgr.path, pkg);
	} catch (e) {
		return { installed: false, version: null };
	}
}

function addon_required_packages(id) {
	if (id != 'sqm') return [];
	let fdef = FEATURES[feature_for_addon(id)];
	return fdef?.packages ?? [];
}

function addon_optional_packages(id) {
	return OPTIONAL_PACKAGES[id] ?? [];
}

function package_size_kb(mgr, pkg) {
	if (!mgr || !pkg) return null;
	let r = mgr.kind == 'apk'
		? sh(shq(mgr.path) + ' info -s ' + shq(pkg) + ' 2>/dev/null')
		: sh(shq(mgr.path) + ' info ' + shq(pkg) + ' 2>/dev/null');
	if (r.rc != 0) return null;
	let m = match(r.out ?? '', /(Installed size|Installed-Size):[[:space:]]*([0-9.]+)[[:space:]]*(KiB|KB|MiB|MB|kB|B)?/i);
	if (!m) return null;
	let n = +m[2];
	let u = length(m) > 3 ? m[3] : null;
	let unit = u ? lc(u) : (mgr.kind == 'apk' ? 'kib' : 'b');
	if (unit == 'mib' || unit == 'mb') n *= 1024;
	else if (unit == 'b') n = n / 1024;
	return max(0, int(n + 0.5));
}

function package_plan(mgr, id, selected) {
	let required = addon_required_packages(id);
	let selected_names = type(selected) == 'array' ? selected : [];
	let missing = [];
	for (let pkg in required)
		if (!package_state(mgr, pkg).installed) push(missing, pkg);
	let optional = [];
	for (let opt in addon_optional_packages(id)) {
		if (package_state(mgr, opt.name).installed) continue;
		let pick = index(selected_names, opt.name) >= 0;
		push(optional, { name: opt.name, label: opt.label, size_kb: package_size_kb(mgr, opt.name), selected: pick });
		if (pick && index(missing, opt.name) < 0) push(missing, opt.name);
	}
	let packages = [];
	for (let pkg in missing)
		push(packages, { name: pkg, size_kb: package_size_kb(mgr, pkg) });
	return { required: required, missing: missing, packages: packages, optional: optional };
}

function feed_file_ready(path) {
	let st = lstat(path);
	if (!st || st.type != 'file' || st.size <= 0 || !access(path, 'r')) return false;
	let text = null;
	try { text = readfile(path, 65536); } catch (e) { text = null; }
	if (text == null) return false;
	for (let line in split(text, '\n')) {
		line = trim(line);
		if (length(line) && substr(line, 0, 1) != '#') return true;
	}
	return false;
}

function feature_feed_ready(mgr) {
	if (!mgr) return false;
	if (mgr.kind != 'apk') return feed_file_ready(FEED_OPKG);
	if (feed_file_ready(FEED_APK)) return true;
	let names = null;
	try { names = lsdir(FEED_APK_DIR); } catch (e) { names = null; }
	for (let name in (names ?? []))
		if (match(name, /\.list$/) && feed_file_ready(FEED_APK_DIR + '/' + name)) return true;
	return false;
}

function package_simulate(mgr, names) {
	if (!mgr || !length(names)) return { ok: true, blockers: [] };
	let cmd = mgr.kind == 'apk'
		? shq(mgr.path) + ' --simulate add ' + join(' ', names) + ' 2>&1'
		: shq(mgr.path) + ' --noaction install ' + join(' ', names) + ' 2>&1';
	let r = sh(cmd);
	if (r.rc != 0)
		return { ok: false, blockers: [ 'The package feeds do not offer the needed packages right now. Check the internet connection and try again.' ] };
	let changed = [];
	for (let line in split(r.out ?? '', '\n')) {
		line = trim(line);
		if (match(line, /^(\([ 0-9\/]+\)[[:space:]]*)?(Upgrading|Downgrading|Removing|Purging|Replacing)[[:space:]]/i)) push(changed, line);
	}
	if (!length(changed)) return { ok: true, blockers: [] };
	return { ok: false, blockers: [ 'Installing these packages would also change packages already on the router: ' +
		join('; ', slice(changed, 0, 4)) + '. Update them separately first.' ] };
}

function add_blocker(list, text) {
	if (text && index(list, text) < 0) push(list, text);
}

function package_preflight(mgr, plan) {
	let blockers = [];
	if (!mgr || !plan || !length(plan.missing)) return blockers;
	/* Whether the packages can be installed is checked in the job, after the feeds are refreshed. */
	if (!feature_feed_ready(mgr)) add_blocker(blockers, 'No trusted package feeds are configured.');
	return blockers;
}

function package_need_kb(plan) {
	let total = 0;
	for (let p in (plan?.packages ?? [])) if (p.size_kb != null) total += p.size_kb;
	return total;
}

function parse_df(out) {
	let found = null;
	for (let raw in split(out ?? '', '\n')) {
		let line = trim(replace(raw, /\r$/, ''));
		if (!line || match(line, /^Filesystem\s/)) continue;
		let cols = split(line, /\s+/);
		if (length(cols) < 4 || !match(cols[3], /^[0-9]+$/)) continue;
		found = +cols[3];
	}
	return found != null && found >= 0 ? found : null;
}

function free_kb(path) {
	let df = find_tool(DF_PATHS);
	if (!df) return null;
	try {
		let r = sh(df + ' -Pk ' + path + ' 2>/dev/null');
		return r.rc == 0 ? parse_df(r.out) : null;
	} catch (e) {
		return null;
	}
}

function storage_path() {
	return stat(STORAGE_PATH) ? STORAGE_PATH : '/';
}

function install_reason(mgr) {
	return mgr ? INSTALL_REASON : NO_MANAGER_REASON;
}

function integration_present(def) {
	for (let path in def.files)
		if (!stat(path)) return false;
	return true;
}

function integration_files_state(def, skip_preserved_config) {
	let present = 0, total = 0;
	for (let path in def.files) {
		// Native package managers keep /etc/config conffiles after removal.
		if (skip_preserved_config && (substr(path, 0, length(CONFIG_DIR) + 1) == CONFIG_DIR + '/' || match(path, /\/etc\/config\//)))
			continue;
		total++;
		if (stat(path)) present++;
	}
	if (present == 0) return 'none';
	if (present == total) return 'all';
	return 'partial';
}

function consistency(def, mgr) {
	let pkg = package_state(mgr, def.pkg);
	let integ = integration_files_state(def, false);
	let integ_installed = integration_files_state(def, true);
	let all = integ == 'all';
	let installed = pkg.installed || integ_installed != 'none';
	if (pkg.unknown === true) {
		return {
			pkg: pkg,
			integration: integ,
			all_files: all,
			installed: installed,
			broken: false,
			reason: null
		};
	}
	let broken = false, reason = null;
	if (pkg.installed) {
		if (!all) {
			broken = true;
			reason = integ == 'partial'
				? 'Integration files are incomplete. Choose Repair to restore the add-on.'
				: 'Integration files are missing. Choose Repair to restore the add-on.';
		}
	} else if (integ_installed != 'none') {
		broken = true;
		reason = integ_installed == 'partial'
			? 'Integration files are incomplete. Choose Repair to restore the add-on.'
			: 'Integration files are present but the package is not installed. Choose Repair to restore the add-on.';
	}
	return {
		pkg: pkg,
		integration: pkg.installed ? integ : integ_installed,
		all_files: all,
		installed: installed,
		broken: broken,
		reason: reason
	};
}

function dawn_conflict() {
	// Absent DAWN config is not a conflict. Existing but unreadable or
	// malformed config is treated conservatively as active steering; only an
	// explicit off/false/0/no switch clears the conflict.
	if (stat(DAWN_CONFIG) == null) return null;
	if (!access(DAWN_CONFIG, 'r')) return 'dawn';
	try {
		const c = cursor(CONFIG_DIR);
		if (c.load('dawn') === false) return 'dawn';
		let seen = false, on = false;
		c.foreach('dawn', 'dawn', (s) => {
			seen = true;
			if (s?.enabled == null) { on = true; return; }
			if (!(lc('' + s.enabled) in [ '0', 'false', 'off', 'no' ])) on = true;
		});
		return (seen ? on : true) ? 'dawn' : null;
	} catch (e) {
		return 'dawn';
	}
}

function adguard_removal_blocker() {
	if (lstat(ADGUARD_LOCK))
		return 'Cannot remove the AdGuard Home integration: an EasyWRT account change did not finish. Check /etc/easywrt-protection/.account-lock and the saved AdGuard Home configuration backup, then retry.';
	if (lstat(ADGUARD_ACCESS))
		return 'Cannot remove the AdGuard Home integration while EasyWRT access is still configured. Open Settings -> AdGuard Home and disconnect EasyWRT (or forget the saved login), then remove this add-on again.';
	if (lstat(ADGUARD_CONFIG)) {
		let st = stat(ADGUARD_CONFIG);
		if (!st || st.type != 'file' || !access(ADGUARD_CONFIG, 'r'))
			return 'Cannot remove the AdGuard Home integration: the AdGuard Home configuration could not be checked. Check /etc/adguardhome/adguardhome.yaml permissions, then retry.';
		let raw = readfile(ADGUARD_CONFIG);
		if (raw == null)
			return 'Cannot remove the AdGuard Home integration: the AdGuard Home configuration could not be checked. Check /etc/adguardhome/adguardhome.yaml permissions, then retry.';
		for (let line in split(raw, '\n')) {
			let text = replace(line, /\r$/, '');
			if (match(text, /^[ \t]*- name: easywrt_[0-9a-f][0-9a-f]*[ \t]*$/))
				return 'Cannot remove the AdGuard Home integration: an EasyWRT-created AdGuard Home account is still present. Remove that account in AdGuard Home or restore your configuration backup, then remove this add-on again.';
		}
	}
	return null;
}

function transaction_finished(tx_doc, entry) {
	if (type(tx_doc) != 'object') return false;
	// A finished removal keeps a 'removed' record so a reinstall can reuse the kept config.
	if (tx_doc.action == 'removed' || tx_doc.completed == true) return true;
	if (tx_doc.completed == false) return false;
	// Baseline records written before the completed marker: import, install and
	// configure keep snapshot and owned hashes once the managed ownership is saved.
	if (type(entry) != 'object' || entry.mode != 'managed') return false;
	let action = tx_doc.action;
	if (action != 'import' && action != 'install' && action != 'reinstall' && action != 'configure') return false;
	return type(tx_doc.snapshot) == 'string' && type(tx_doc.owned) == 'object' && tx_doc.rollback == null;
}

function service_ownership_blocker(service, label) {
	let entry = null;
	let state = lstat(OWNERSHIP_STATE);
	if (state) {
		let parent = lstat(replace(OWNERSHIP_STATE, /\/[^\/]*$/, '') || '/');
		if (state.type != 'file' || state.nlink != 1 || (state.mode & 0o077) || state.size > 65536 ||
		    !parent || parent.type != 'directory' || parent.uid != state.uid || !access(OWNERSHIP_STATE, 'r'))
			return 'Cannot remove the ' + label + ' integration: EasyWRT ownership state could not be checked.';
		let raw = null;
		try { raw = readfile(OWNERSHIP_STATE, 65536); } catch (e) { raw = null; }
		if (raw == null)
			return 'Cannot remove the ' + label + ' integration: EasyWRT ownership state could not be checked.';
		let doc = null;
		try { doc = json(raw); } catch (e) { doc = null; }
		if (type(doc) != 'object' || doc.schema != 1 || type(doc.services) != 'object')
			return 'Cannot remove the ' + label + ' integration: EasyWRT ownership state could not be checked.';
		entry = doc.services[service];
		if (entry != null && type(entry) != 'object')
			return 'Cannot remove the ' + label + ' integration: EasyWRT ownership state could not be checked.';
	}
	let tx = TRANSACTION_DIR + '/' + service + '.json';
	if (lstat(tx)) {
		let tx_doc = null;
		try { tx_doc = json(readfile(tx, 65536)); } catch (e) { tx_doc = null; }
		if (!transaction_finished(tx_doc, entry))
			return 'Cannot remove the ' + label + ' integration: an EasyWRT ' + label + ' operation did not finish. Finish or retry the operation, then remove this add-on again.';
	}
	if (entry == null) return null;
	let mode = entry.mode;
	if (mode == null || mode == 'unknown' || mode == 'external' || mode == 'none') return null;
	if (mode != 'managed' && mode != 'connected')
		return 'Cannot remove the ' + label + ' integration: EasyWRT ownership state could not be checked.';
	// Legacy unpair deleted the saved AdGuard login without clearing connected state.
	if (mode == 'connected' && service == 'adguard' && entry.account_owned !== true && !lstat(ADGUARD_ACCESS))
		return null;
	if (service == 'usteer') {
		let action = mode == 'managed' ? 'Remove' : 'Disconnect';
		let kept = mode == 'managed'
			? ' If EasyWRT imported your existing uSteer setup, Remove restores your own settings and keeps them.' : '';
		return 'Cannot remove the uSteer integration while EasyWRT still manages the connection. Open Settings > Wi-Fi Optimization, choose ' + action + ', then remove this add-on.' + kept;
	}
	return 'Cannot remove the ' + label + ' integration while EasyWRT still manages the connection. Disconnect or remove the EasyWRT connection first.';
}

function special_removal_blocker(def) {
	if (def.id == 'sqm' && lstat(TRANSACTION_DIR + '/sqm.json')) {
		let tx;
		try { tx = json(readfile(TRANSACTION_DIR + '/sqm.json', 65536)); } catch (e) {}
		if (tx?.state != 'applied') return 'Finish or recover the pending Smart Queue change before removal.';
	}
	if (def.id == 'parental' && lstat(TRANSACTION_DIR + '/parental.json'))
		return 'Finish or recover the pending operation before removing this add-on.';
	if (def.id == 'speedtest' && speedtest_active()) return 'A speed test is running.';
	if (def.id == 'adguard') return service_ownership_blocker('adguard', 'AdGuard Home') ?? adguard_removal_blocker();
	if (def.id == 'usteer') return service_ownership_blocker('usteer', 'uSteer');
	return null;
}

function build_inventory(cat) {
	let mgr = manager();
	if (__installed_cache) {
		let db = mgr ? (mgr.kind == 'apk' ? APK_DB : OPKG_DB) : null;
		let st = db ? stat(db) : null;
		// A transaction can rewrite the DB within the same stat second.
		if (!st || st.mtime >= time()) __installed_cache = null;
	}
	if (cat == null) cat = load_catalog();
	// Offline is only reported from an explicit local marker. Reads never probe
	// the network, so an ordinary unreachable internet connection is not guessed.
	let offline = !!stat(OFFLINE_FLAG);
	let writable = !!access(WRITABLE_PATH, 'w');
	let cat_ok = cat?.ok === true;
	let cat_reason = cat_ok ? null : (cat?.reason ?? INSTALL_REASON);
	let install_reason_text = cat_ok ? NOT_IN_CATALOG_REASON : install_reason(mgr);
	let mgr_busy = manager_busy();
	let upd_busy = update_busy();
	let op_busy = operation_busy();
	let busy = mgr_busy || upd_busy || op_busy;
	let cap_reason = null;
	let can_install = false;
	if (!cat_ok) cap_reason = install_reason(mgr);
	else if (!mgr) cap_reason = NO_MANAGER_REASON;
	else if (offline) cap_reason = 'Router is offline.';
	else if (!writable) cap_reason = 'Router storage is not writable.';
	else if (busy) cap_reason = 'Another package operation is in progress.';
	else can_install = true;
	let packages = [];
	let installed_by_id = {};

	for (let def in ADDONS) {
		let cons = consistency(def, mgr);
		let pkg = cons.pkg;
		let entry = cat_ok && index(CATALOG_IDS, def.id) >= 0 ? cat.doc.packages[def.id] : null;
		// New optional modules that are neither installed nor offered by this
		// catalog stay out of the list so older catalogs keep their exact shape.
		if (index(LEGACY_IDS, def.id) < 0 && !entry && !pkg.installed) continue;
		let integration = cons.integration;
		let integration_all = cons.all_files;
		let installed = cons.installed;
		let broken = cons.broken;
		let partial = integration == 'partial';
		let route = integration_all ? def.route : null;
		let action = 'unavailable', reason = null, available = false;
		let update_available = false;
		if (installed && entry && pkg.installed && pkg.version) {
			let cmp = compare_versions(entry.version, pkg.version);
			if (cmp != null && cmp > 0) update_available = true;
		}

		if (entry && !installed) {
			let kind = mgr ? (mgr.kind == 'apk' ? 'apk' : 'ipk') : null;
			let fmt = kind ? entry[kind] : null;
			let missing_dep = null, dep_unknown = false;
			if (mgr) {
				for (let dep in entry.depends) {
					let ds = package_state(mgr, dep);
					if (ds.unknown === true) { dep_unknown = true; break; }
					if (!ds.installed) { missing_dep = dep; break; }
				}
				if (!missing_dep && !dep_unknown) {
					for (let dep_id in def.dependencies) {
						let dep_def = addon_def(dep_id);
						if (dep_def && !package_state(mgr, dep_def.pkg).installed) {
							missing_dep = dep_def.pkg;
							break;
						}
					}
				}
			}
			if (dep_unknown) reason = 'Package state is unavailable while the package manager is busy.';
			else if (missing_dep) reason = 'Missing dependency: ' + missing_dep + '.';
			else if (!fmt) reason = 'No compatible package format is available for this router.';
			else if (fmt.arch != 'all') reason = 'The package architecture is not compatible with this router.';
			else {
				let av = verify_artifact(fmt);
				if (!av.ok) reason = av.code == 'missing'
					? 'The package file is unavailable.'
					: 'The package file does not match the signed catalog.';
				else { available = true; action = 'install'; reason = null; }
			}
		}

		let state = installed ? 'installed' : (available ? 'available' : 'unavailable');
		if (partial) {
			state = 'broken';
			action = 'unavailable';
			route = null;
			reason = cons.reason;
		} else if (installed) {
			if (broken && index(LEGACY_IDS, def.id) < 0) {
				state = 'broken';
				action = 'unavailable';
				route = null;
				reason = cons.reason ?? 'Integration files are missing.';
			} else if (!integration_all) {
				action = 'unavailable';
				route = null;
				reason = index(LEGACY_IDS, def.id) >= 0
					? 'Files are missing. Update EasyWRT to restore them.'
					: (cons.reason ?? 'Integration files are missing.');
				if (index(OPTIONAL_IDS, def.id) >= 0) state = 'broken';
			} else if (update_available) {
				action = 'update';
				reason = null;
			} else if (def.setup && !def.setup()) {
				action = 'setup';
				reason = def.id == 'adguard' && adguard_base_present()
					? 'Connect EasyWRT to AdGuard Home.' : def.setupReason;
			} else {
				action = 'open';
			}
		} else if (!available) {
			action = 'unavailable';
			reason = reason ?? install_reason_text;
		}
		/* an add-on whose required add-on was removed (e.g. outside EasyWRT) cannot work */
		/* (Multi AP without Wi-Fi is handled as a mode inconsistency) */
		if (installed && state == 'installed' && mgr && def.id != 'multiap')
			for (let dep_id in def.dependencies) {
				let dep_def = addon_def(dep_id);
				if (dep_def && !consistency(dep_def, mgr).installed) {
					action = 'unavailable';
					route = null;
					reason = 'Needs ' + dep_def.name + '. Install it again in Settings > Add-ons.';
					break;
				}
			}

		let remove_blocker = null;
		if (installed) {
			let special = special_removal_blocker(def);
			if (special) remove_blocker = special;
			else if (broken || !integration_all) remove_blocker = index(LEGACY_IDS, def.id) >= 0 && !integration_all
				? 'Files are missing. Update EasyWRT to restore them.'
				: (cons.reason ?? 'Integration files are missing.');
			else if (index(OPTIONAL_IDS, def.id) < 0) remove_blocker = REMOVE_LIMIT_REASON;
			else if (!cat_ok) remove_blocker = cat.reason;
			else if (entry == null) remove_blocker = NOT_IN_CATALOG_REASON;
			else if (!pkg.installed) remove_blocker = cons.reason ?? 'Integration files are missing.';
			else if (mgr_busy) remove_blocker = 'The package manager is busy.';
			else if (upd_busy) remove_blocker = 'An update is in progress.';
			else if (op_busy) remove_blocker = 'Another add-on operation is in progress.';
		}
		let can_remove = installed && !broken && integration_all && pkg.installed &&
			index(OPTIONAL_IDS, def.id) >= 0 && cat_ok && entry != null &&
			!busy && remove_blocker == null;

		installed_by_id[def.id] = installed;
		let missing_packages = [];
		let fdef = FEATURES[feature_for_addon(def.id)];
		if (installed && fdef)
			for (let p in fdef.packages) {
				let ps = package_state(mgr, p);
				if (!ps.installed && !ps.unknown) push(missing_packages, p);
			}
		push(packages, {
			id: def.id,
			name: def.name,
			package: def.pkg,
			summary: def.summary,
			installed: installed,
			available: available,
			state: state,
			version: pkg.installed ? pkg.version : null,
			update_available: update_available,
			health: installed ? (broken ? 'broken' : 'ok') : 'not_installed',
			action: action,
			route: route,
			reason: reason,
			remove_blocker: can_remove ? null : remove_blocker,
			dependencies: slice(def.dependencies),
			missing: missing_packages,
			can_remove: can_remove
		});
	}

	/* like the removal review: an add-on another installed add-on needs stays */
	for (let p in packages) {
		if (!p.can_remove) continue;
		for (let q in packages)
			if (q.id != p.id && q.installed && index(q.dependencies, p.id) >= 0) {
				p.can_remove = false;
				p.remove_blocker = q.name + ' depends on ' + p.name + '.';
				break;
			}
	}

	let mode = installed_by_id.multiap ? 'multiap' : installed_by_id.wifi ? 'wifi' : 'core';
	let storage = storage_path();
	return {
		mode: mode,
		capabilities: {
			package_manager: !!mgr,
			manager: mgr ? mgr.kind : null,
			install: can_install,
			reason: cap_reason,
			writable: writable,
			free_kb: free_kb(storage),
			tmp_kb: free_kb(TMP_PATH),
			offline: offline
		},
		packages: packages
	};
}

function known_id(id) {
	return type(id) == 'string' && index(KNOWN_IDS, id) >= 0;
}

function optional_id(id) {
	return type(id) == 'string' && index(OPTIONAL_IDS, id) >= 0;
}

function normalize_operation(value) {
	if (value == null || value === '') return { ok: true, value: 'install' };
	if (type(value) != 'string' || index(OPERATIONS, value) < 0)
		return { ok: false, value: null };
	return { ok: true, value: value };
}

function parse_selection(args, operation) {
	let raw = args?.ids;
	let ids = [], blockers = [];
	if (raw == null) raw = [];
	if (type(raw) != 'array') {
		push(blockers, 'Add-on selection must be a list.');
		return { ids: ids, blockers: blockers, malformed: true };
	}
	for (let value in raw) {
		if (type(value) != 'string') {
			push(blockers, 'Invalid add-on ID.');
			continue;
		}
		if (!known_id(value)) {
			push(blockers, 'Unknown add-on: ' + substr(value, 0, 64));
			continue;
		}
		if (operation == 'remove' && index(OPTIONAL_IDS, value) < 0)
			push(blockers, REMOVE_LIMIT_REASON);
		if (index(ids, value) < 0) push(ids, value);
	}
	return { ids: ids, blockers: blockers, malformed: false };
}

function catalog_entry_for_package(cat, pkg) {
	for (let id in keys(cat.doc.packages)) {
		let entry = cat.doc.packages[id];
		if (entry.package == pkg) return entry;
	}
	return null;
}

function install_need_kb(cat, items, mgr) {
	if (!mgr) return 0;
	let kind = mgr.kind == 'apk' ? 'apk' : 'ipk';
	let seen = {}, total = 0;
	function add_pkg(pkg, entry) {
		if (!entry || seen[pkg]) return;
		let fmt = entry[kind];
		if (!fmt) return;
		seen[pkg] = true;
		total += fmt.size;
		for (let dep in entry.depends) {
			if (seen[dep]) continue;
			if (package_state(mgr, dep).installed) continue;
			let de = catalog_entry_for_package(cat, dep);
			if (de) add_pkg(dep, de);
		}
	}
	for (let item in items) add_pkg(item.def.pkg, item.entry);
	return total > 0 ? max(1, int((total + 1023) / 1024)) : 0;
}

function space_blockers(cat, items, mgr, extra_kb) {
	let blockers = [];
	if (!mgr || !items || !length(items)) return blockers;
	let need = install_need_kb(cat, items, mgr) + (extra_kb ?? 0);
	if (need <= 0) return blockers;
	let storage = storage_path();
	let label = storage == STORAGE_PATH ? '/' + 'overlay' : 'the writable root';
	let ov = free_kb(storage);
	let tp = free_kb(TMP_PATH);
	if (ov == null) add_blocker(blockers, 'Free space on ' + label + ' could not be determined.');
	else if (ov < need) add_blocker(blockers, 'Not enough free space on ' + label + '.');
	if (tp == null) add_blocker(blockers, 'Free space on /tmp could not be determined.');
	else if (tp < need) add_blocker(blockers, 'Not enough free space on /tmp.');
	return blockers;
}

function preflight_common(cat, def, entry, operation, opts) {
	let blockers = [];
	let block = function(text) { add_blocker(blockers, text); };
	let mgr = manager();

	if (!entry) {
		block(NOT_IN_CATALOG_REASON);
		return { blockers: blockers };
	}
	if (!mgr) block(NO_MANAGER_REASON);
	if (!access(WRITABLE_PATH, 'w')) block('Router storage is not writable.');
	if (!!stat(OFFLINE_FLAG)) block('Router is offline.');
	if (!access(LOCK_PARENT, 'w')) block('Add-on operations are not permitted on this router.');
	let busy = manager_busy();
	if (busy) block('The package manager is busy.');

	/* package state cannot be read while the package manager is busy */
	if (mgr && !busy) {
		let core = package_state(mgr, RECOVERY_PKG);
		if (!core.installed || !core.version)
			block('EasyWRT core ' + cat.doc.core + ' is required.');
		else if (core.version != cat.doc.core)
			block('This catalog requires EasyWRT core ' + cat.doc.core + '; installed ' + core.version + '.');

		let kind = mgr.kind == 'apk' ? 'apk' : 'ipk';
		let fmt = entry[kind];
		if (!fmt) block('No compatible package format is available for this router.');
		else if (fmt.arch != 'all') block('The package architecture is not compatible with this router.');

		let rec = cat.doc.recovery[kind];
		if (!rec) block('A compatible recovery package is unavailable.');
		else if (rec.arch != 'all') block('The recovery package architecture is not compatible with this router.');
		else {
			let rv = verify_artifact(rec);
			if (!rv.ok) block(rv.code == 'missing'
				? 'A compatible recovery package is unavailable.'
				: 'The recovery package does not match the signed catalog.');
		}

		if (operation != 'remove' && fmt && fmt.arch == 'all') {
			let av = verify_artifact(fmt);
			if (!av.ok) block(av.code == 'missing'
				? 'The ' + def.name + ' package file is unavailable.'
				: 'The ' + def.name + ' package file does not match the signed catalog.');
		}

		if (operation != 'remove') {
			let planned = opts?.planned || {};
			for (let dep in entry.depends) {
				if (planned[dep]) continue;
				let ds = package_state(mgr, dep);
				if (!ds.installed) block('Missing dependency: ' + dep + '.');
			}
			for (let dep_id in def.dependencies) {
				let dep_def = addon_def(dep_id);
				if (dep_def && !planned[dep_def.pkg] && !package_state(mgr, dep_def.pkg).installed)
					block('Missing dependency: ' + dep_def.pkg + '.');
			}
		} else {
			for (let other in ADDONS) {
				if (other.id == def.id) continue;
				if (index(other.dependencies, def.id) >= 0 && package_state(mgr, other.pkg).installed)
					block(other.name + ' depends on ' + def.name + '.');
			}
			for (let oid in keys(cat.doc.packages)) {
				if (oid == def.id) continue;
				let oe = cat.doc.packages[oid];
				if (index(oe.depends, def.pkg) >= 0 && package_state(mgr, oe.package).installed) {
					let od = addon_def(oid);
					block((od ? od.name : oe.package) + ' depends on ' + def.name + '.');
				}
			}
		}
	}

	if (operation == 'install' && def.id == 'usteer' && dawn_conflict())
		block('DAWN is configured and conflicts with uSteer. Disable or remove DAWN before installing uSteer.');
	if (operation == 'remove') {
		let why = special_removal_blocker(def);
		if (why) block(why);
	}
	if (manager_busy()) block('The package manager is busy.');
	if (update_busy()) block('An update is in progress.');
	if (!opts?.own_lock && operation_busy()) block('Another add-on operation is in progress.');
	return { blockers: blockers };
}

function review(args) {
	let cat = load_catalog();
	let inv = build_inventory(cat);
	let mgr = manager();
	let op = normalize_operation(args?.operation);
	let operation = op.ok ? op.value : (type(args?.operation) == 'string' ? args.operation : null);
	let blockers = [], warnings = [], ids = [], items = [];

	if (!op.ok) {
		push(blockers, 'Unsupported add-on operation.');
		return { ok: false, ids: [], items: [], blockers: blockers, warnings: warnings,
			can_apply: false, reason: blockers[0], operation: operation };
	}

	let parsed = parse_selection(args, op.value);
	ids = parsed.ids;
	for (let b in parsed.blockers) push(blockers, b);
	let cat_ok = cat.ok === true;
	let common = [];

	for (let id in ids) {
		let def = addon_def(id);
		let item = null;
		for (let p in inv.packages)
			if (p.id == id) { item = p; break; }
		if (!def) continue;
		if (!item) {
			let c0 = consistency(def, mgr);
			item = { id: def.id, name: def.name, installed: c0.installed,
				action: 'unavailable', reason: cat_ok ? NOT_IN_CATALOG_REASON : install_reason(mgr) };
		}
		let action = item.action, item_reason = item.reason;
		let optional = index(OPTIONAL_IDS, id) >= 0;
		let entry = cat_ok ? cat.doc.packages[id] : null;
		let cons = consistency(def, mgr);

		if (!optional && op.value == 'remove') {
			action = 'unavailable';
			item_reason = REMOVE_LIMIT_REASON;
			add_blocker(blockers, item_reason);
			push(items, { id: item.id, name: item.name, action: action, reason: item_reason });
			continue;
		}

		if (op.value == 'remove') {
			if (id == 'parental') push(warnings, 'Pauses and schedules will stop. Profiles and settings are kept.');
			if (id == 'sqm') push(warnings, 'Removing the panel keeps Smart Queue and Automatic speed settings. Automatic speed will be off if you install it again.');
			let special = special_removal_blocker(def);
			if (special) add_blocker(blockers, special);
		}
		if (cons.broken && (op.value == 'install' || op.value == 'remove')) {
			action = 'unavailable';
			item_reason = cons.reason;
			add_blocker(blockers, cons.reason);
			push(items, { id: item.id, name: item.name, action: action, reason: item_reason });
			continue;
		}

		if (op.value == 'remove') {
			if (!cons.installed) {
				action = 'unavailable';
				item_reason = def.name + ' is not installed.';
				add_blocker(blockers, item_reason);
			} else if (!cat_ok) {
				action = 'remove';
				item_reason = null;
				add_blocker(blockers, cat.reason);
			} else if (!entry) {
				action = 'unavailable';
				item_reason = NOT_IN_CATALOG_REASON;
				add_blocker(blockers, NOT_IN_CATALOG_REASON);
			} else {
				action = 'remove';
				item_reason = null;
				push(common, { def: def, entry: entry });
			}
		} else if (op.value == 'repair') {
			if (!cat_ok) {
				if (!cons.installed) add_blocker(blockers, cat.reason);
				else { action = 'unavailable'; item_reason = cat.reason; add_blocker(blockers, cat.reason); }
			} else if (!entry) {
				action = 'unavailable';
				item_reason = NOT_IN_CATALOG_REASON;
				add_blocker(blockers, NOT_IN_CATALOG_REASON);
			} else if (!cons.installed) {
				action = 'unavailable';
				item_reason = def.name + ' is not installed.';
				add_blocker(blockers, item_reason);
			} else if (!cons.broken) {
				action = 'unavailable';
				item_reason = def.name + ' does not need repair.';
				add_blocker(blockers, item_reason);
			} else {
				action = 'repair';
				item_reason = null;
				push(common, { def: def, entry: entry });
			}
		} else if (op.value == 'update') {
			if (!cat_ok) {
				if (!cons.installed) add_blocker(blockers, cat.reason);
				else { action = 'unavailable'; item_reason = cat.reason; add_blocker(blockers, cat.reason); }
			} else if (!entry) {
				action = 'unavailable';
				item_reason = NOT_IN_CATALOG_REASON;
				add_blocker(blockers, NOT_IN_CATALOG_REASON);
			} else if (!cons.installed || !cons.pkg.installed) {
				action = 'unavailable';
				item_reason = def.name + ' is not installed.';
				add_blocker(blockers, item_reason);
			} else {
				let cmp = compare_versions(entry.version, cons.pkg.version);
				if (!(cmp != null && cmp > 0)) {
					action = 'unavailable';
					item_reason = def.name + ' is already up to date.';
					add_blocker(blockers, item_reason);
				} else {
					action = 'update';
					item_reason = null;
					push(common, { def: def, entry: entry });
				}
			}
		} else {
			if (!cat_ok) {
				if (!cons.installed) add_blocker(blockers, cat.reason);
			} else if (!entry) {
				action = 'unavailable';
				item_reason = NOT_IN_CATALOG_REASON;
				add_blocker(blockers, NOT_IN_CATALOG_REASON);
			} else if (cons.installed) {
				add_blocker(blockers, def.name + ' is already installed.');
			} else {
				action = 'install';
				item_reason = null;
				push(common, { def: def, entry: entry });
			}
		}
		push(items, { id: item.id, name: item.name, action: action, reason: item_reason });
	}

	let planned = {};
	let plan = null;
	if (op.value == 'install')
		for (let c in common) {
			planned[c.def.pkg] = true;
			for (let pkg in addon_required_packages(c.def.id)) planned[pkg] = true;
		}
	for (let c in common) {
		let pre = preflight_common(cat, c.def, c.entry, op.value, { own_lock: false, planned: planned });
		for (let b in pre.blockers) add_blocker(blockers, b);
	}
	if (op.value != 'remove' && cat_ok && mgr && length(common)) {
		if (op.value == 'install') {
			plan = { missing: [], packages: [], optional: [] };
			for (let c in common) {
				let one = package_plan(mgr, c.def.id, []);
				for (let p in one.packages)
					if (index(plan.missing, p.name) < 0) {
						push(plan.missing, p.name);
						push(plan.packages, p);
					}
				for (let o in one.optional) push(plan.optional, o);
			}
			for (let b in package_preflight(mgr, plan)) add_blocker(blockers, b);
		}
		for (let b in space_blockers(cat, common, mgr, package_need_kb(plan))) add_blocker(blockers, b);
	}

	let can_apply = op.ok && !parsed.malformed && length(ids) > 0 && length(blockers) == 0 && cat_ok;
	let reason = !cat_ok ? cat.reason : (length(blockers) ? blockers[0] : null);
	return {
		ok: length(blockers) == 0,
		ids: ids,
		items: items,
		blockers: blockers,
		warnings: warnings,
		can_apply: can_apply,
		reason: reason,
		operation: op.value,
		packages: plan ? plan.packages : [],
		optional: plan ? plan.optional : []
	};
}

function valid_job_id(id) {
	return type(id) == 'string' && match(id, JOB_RE) != null;
}

function job_path(id) {
	return JOB_DIR + '/' + id + '.json';
}

function ensure_job_dir() {
	let st = lstat(JOB_DIR);
	let parent = lstat(replace(JOB_DIR, /\/[^\/]*$/, '') || '/');
	if (st) {
		if (st.type != 'directory' || (st.mode & 0o077) != 0) return false;
		if (parent && st.uid != parent.uid) return false;
		return true;
	}
	if (!mkdir(JOB_DIR, 0o700)) return false;
	st = lstat(JOB_DIR);
	return !!(st && st.type == 'directory' && (st.mode & 0o077) == 0);
}

function read_job_record(id) {
	if (!valid_job_id(id)) return null;
	let path = job_path(id);
	let st = lstat(path);
	let dir = lstat(JOB_DIR);
	if (!st || st.type != 'file' || st.size <= 0 || st.size > JOB_MAX ||
		(st.mode & 0o022) != 0 || (dir && st.uid != dir.uid)) return null;
	let raw = null;
	try { raw = readfile(path, JOB_MAX); } catch (e) { raw = null; }
	if (raw == null) return null;
	let job = null;
	try { job = json(raw); } catch (e) { job = null; }
	if (type(job) != 'object' || job.id != id) return null;
	return job;
}

function write_job_record(id, job) {
	if (!ensure_job_dir()) return false;
	let path = job_path(id);
	let tmp = path + '.tmp.' + pid();
	unlink(tmp);
	let f = open(tmp, 'wx', 0o600);
	if (!f) return false;
	let text = sprintf('%J\n', job);
	let ok = f.write(text) == length(text);
	f.close();
	if (!ok || !chmod(tmp, 0o600) || !rename(tmp, path)) {
		unlink(tmp);
		return false;
	}
	return true;
}

function cleanup_jobs() {
	let entries = null;
	try { entries = lsdir(JOB_DIR); } catch (e) { entries = null; }
	if (entries == null) return;
	let now = time();
	for (let name in entries) {
		if (type(name) != 'string' ||
			!match(name, /^[a-z0-9][a-z0-9-]{0,63}\.json(\.tmp\.[0-9]+)?$/)) continue;
		let path = JOB_DIR + '/' + name;
		let st = lstat(path);
		if (!st || st.type != 'file') continue;
		let max_age = match(name, /\.tmp\./) ? 60 : 3600;
		if (st.mtime != null && now - st.mtime > max_age) unlink(path);
	}
}

function new_job_id() {
	let tag = '';
	try { tag = replace(trim(readfile('/proc/sys/kernel/random/uuid') ?? ''), /[^a-z0-9]/g, ''); } catch (e) { tag = ''; }
	tag = substr(tag, 0, 8);
	let id = 'a' + time() + '-' + pid() + (tag !== '' ? '-' + tag : '');
	return match(id, JOB_RE) ? id : 'a' + time() + '-' + pid();
}

function job_stopped_reason(job) {
	if (type(job) != 'object' || job.done === true) return null;
	if (job.pid && !job_pid_alive(+job.pid))
		return 'The add-on job stopped before it finished.';
	if (!job.pid && job.t0 != null && time() - job.t0 > LOCK_GRACE)
		return 'The add-on job did not start.';
	return null;
}

function safe_recovery(raw) {
	if (type(raw) != 'array') return null;
	let out = [];
	for (let item in raw) {
		if (type(item) == 'string' && length(item)) {
			push(out, item);
		} else if (type(item) == 'object' && item &&
			type(item.target) == 'string' && length(item.target)) {
			let entry = { target: item.target };
			if (type(item.backup) == 'string' && length(item.backup))
				entry.backup = item.backup;
			push(out, entry);
		}
	}
	return out;
}

function job_view(job, allow_stop) {
	if (type(job) != 'object') return null;
	let done = job.done === true;
	let ok = done ? (job.ok === true ? true : (job.ok === false ? false : null)) : null;
	let error = job.error ?? null;
	let reason = job.reason ?? null;
	if (!done && allow_stop !== false) {
		let stopped = job_stopped_reason(job);
		if (stopped) {
			done = true; ok = false; error = 'stopped';
			reason = stopped;
		}
	}
	let steps = [];
	for (let st in (type(job.steps) == 'array' ? job.steps : []))
		push(steps, { id: st.id, text: st.text, status: st.status, detail: st.detail ?? null });
	let result = type(job.result) == 'object' ? job.result : null;
	if (result != null && 'recovery' in result) {
		let safe = safe_recovery(result.recovery);
		if (safe != null) result.recovery = safe;
		else delete result.recovery;
	}
	let v = {
		id: job.id, kind: job.kind ?? null, operation: job.operation ?? null,
		service: job.service ?? null, action: job.action ?? null,
		done: done, ok: ok, error: error, reason: reason,
		blockers: type(job.blockers) == 'array' ? job.blockers : [],
		warnings: type(job.warnings) == 'array' ? job.warnings : [],
		steps: steps, result: result, t0: job.t0 ?? null, t1: job.t1 ?? null
	};
	if (job.mode != null) v.mode = job.mode;
	if (job.feature != null) v.feature = job.feature;
	if (job.ids != null) v.ids = job.ids;
	if (job.current != null) v.current = job.current;
	if (job.choice != null) v.choice = job.choice;
	if (result != null) {
		if (result.results != null) v.results = result.results;
		if (result.applied != null) v.applied = result.applied;
		if (result.current != null) v.current = result.current;
		if (result.mode != null) v.mode = result.mode;
		if (result.operation != null) v.operation = result.operation;
		if (result.ids != null) v.ids = result.ids;
		if (result.error != null) v.error = result.error;
		if (result.reason != null) v.reason = result.reason;
		if (type(result.blockers) == 'array' && length(result.blockers)) v.blockers = result.blockers;
		if (type(result.warnings) == 'array' && length(result.warnings)) v.warnings = result.warnings;
		if (result.partial != null) v.partial = result.partial;
		if (result.ownership != null) v.ownership = result.ownership;
		if (result.dns != null) v.dns = result.dns;
		if (result.choice != null) v.choice = result.choice;
		if (result.recovery != null) v.recovery = result.recovery;
	}
	return v;
}

function job_status(args, service) {
	let id = args?.id;
	let label = service == 'adguard' ? 'AdGuard Home' : service == 'usteer' ? 'uSteer' : 'add-on';
	let empty = {
		id: null, kind: null, operation: null, service: null, action: null,
		done: true, ok: false, error: null, reason: null, blockers: [], warnings: [],
		steps: [], result: null
	};
	if (!valid_job_id(id)) {
		empty.id = type(id) == 'string' ? substr(id, 0, 64) : null;
		empty.error = 'invalid_id';
		empty.reason = 'Invalid job ID.';
		return empty;
	}
	let job = read_job_record(id);
	if (!job) {
		let owner = lock_owner();
		if (match(owner, /^addon:[0-9]+:/) && substr(owner, length(owner) - length(id) - 1) == ':' + id)
			lock_recover_stale();
		empty.id = id;
		empty.error = 'not_found';
		empty.reason = 'No matching ' + label + ' job was found.';
		return empty;
	}
	// Package/mode jobs stay on the generic add-on status method; lifecycle
	// jobs stay on their own service-scoped method.
	let visible = service != null
		? (job.kind == 'service' && job.service == service)
		: job.kind != 'service';
	if (!visible) {
		empty.id = id;
		empty.error = 'not_found';
		empty.reason = 'No matching ' + label + ' job was found.';
		return empty;
	}
	let v = job_view(job);
	if (v.done) {
		let resolved = lock_with_guard(() => {
			let cur = read_job_record(id);
			if (!cur) return null;
			if (cur.done !== true) {
				let reason = job_stopped_reason(cur);
				if (!reason) return job_view(cur);
				cur.done = true;
				cur.ok = false;
				cur.error = 'stopped';
				cur.reason = reason;
				if (!write_job_record(id, cur)) return null;
			}
			lock_remove_stale_raw();
			return job_view(cur);
		});
		if (type(resolved) == 'object' && resolved) v = resolved;
		else v = job_view(job, false);
	}
	return v;
}

function launch_job(id) {
	if (!access(JOB_HELPER, 'x')) return false;
	let runner = JOB_HELPER + ' ' + shq(id) + ' </dev/null >/dev/null 2>&1';
	let ubus = find_tool(UBUS_PATHS);
	if (!ubus) {
		let rc = system('(' + runner + ' &) >/dev/null 2>&1');
		return rc == 0;
	}
	let doc = {
		name: 'easywrt-addons-job',
		instances: { run: { command: [ '/bin/sh', '-c', runner ] } }
	};
	let jsonText = sprintf('%J', doc);
	system(shq(ubus) + ' -t 5 call service delete ' +
		shq(sprintf('%J', { name: 'easywrt-addons-job' })) + ' >/dev/null 2>&1 </dev/null');
	let rc = system(shq(ubus) + ' -t 5 call service set ' + shq(jsonText) +
		' >/dev/null 2>&1 </dev/null');
	return rc == 0;
}

/* Package hooks ask for an rpcd reload by leaving this marker; the watcher they
 * start is killed with the job's procd instance, so the job does the reload. */
const RPCD_RELOAD_MARKER = '/var/run/easywrt/.easywrt-rpcd-reload';

function finish_job(job, result, token) {
	if (lstat(RPCD_RELOAD_MARKER)) {
		unlink(RPCD_RELOAD_MARKER);
		sh('rm -rf ' + shq(RPCD_RELOAD_MARKER + '.worker') + ' ' + shq(TMP_PATH) + '/luci-indexcache* ' +
			shq(TMP_PATH) + '/luci-modulecache/* 2>/dev/null; ' + shq(RPCD_INIT) + ' reload >/dev/null 2>&1');
	}
	job.done = true;
	job.ok = result?.ok === true;
	job.error = result?.error ?? null;
	job.reason = result?.reason ?? null;
	job.blockers = type(result?.blockers) == 'array' ? result.blockers : [];
	job.warnings = type(result?.warnings) == 'array' ? result.warnings : [];
	job.result = result ?? null;
	job.t1 = time();
	if (result?.current != null) job.current = result.current;
	if (result?.mode != null) job.mode = result.mode;
	if (token) lock_release(token);
	write_job_record(job.id, job);
}

function apply_preflight_locked(cat, id, operation, selected) {
	let def = addon_def(id);
	let entry = cat?.ok === true ? cat.doc.packages[id] : null;
	if (!def || !entry)
		return { ok: false, error: 'blocked', reason: NOT_IN_CATALOG_REASON, blockers: [ NOT_IN_CATALOG_REASON ] };
	let mgr = manager();
	let plan = operation != 'install' || !mgr ? null : package_plan(mgr, id, selected);
	let planned = {};
	if (operation == 'install') {
		planned[def.pkg] = true;
		for (let pkg in addon_required_packages(id)) planned[pkg] = true;
		for (let pkg in (plan?.missing ?? [])) planned[pkg] = true;
	}
	let pre = preflight_common(cat, def, entry, operation, { own_lock: true, planned: planned });
	if (!mgr) add_blocker(pre.blockers, NO_MANAGER_REASON);
	if (mgr) {
		let cons = consistency(def, mgr);
		if (operation == 'install') {
			if (cons.broken) add_blocker(pre.blockers, cons.reason);
			else if (cons.installed) add_blocker(pre.blockers, def.name + ' is already installed.');
		} else if (operation == 'remove') {
			if (cons.broken) add_blocker(pre.blockers, cons.reason);
			else if (!cons.installed) add_blocker(pre.blockers, def.name + ' is not installed.');
		} else if (operation == 'repair') {
			if (!cons.installed) add_blocker(pre.blockers, def.name + ' is not installed.');
			else if (!cons.broken) add_blocker(pre.blockers, def.name + ' does not need repair.');
		} else if (operation == 'update') {
			if (!cons.installed || !cons.pkg.installed) add_blocker(pre.blockers, def.name + ' is not installed.');
			else {
				let cmp = compare_versions(entry.version, cons.pkg.version);
				if (!(cmp != null && cmp > 0)) add_blocker(pre.blockers, def.name + ' is already up to date.');
			}
		}
		if (operation != 'remove') {
			for (let b in package_preflight(mgr, plan)) add_blocker(pre.blockers, b);
			for (let b in space_blockers(cat, [ { def: def, entry: entry } ], mgr, package_need_kb(plan)))
				add_blocker(pre.blockers, b);
		}
	}
	if (length(pre.blockers))
		return { ok: false, error: 'blocked', reason: pre.blockers[0], blockers: pre.blockers };
	return { ok: true, def: def, entry: entry, mgr: mgr, plan: plan };
}

function start_apply(args) {
	let cat = load_catalog();
	if (!cat.ok) return { ok: false, error: 'install_unavailable', reason: cat.reason,
		blockers: [ cat.reason ] };

	let op = normalize_operation(args?.operation);
	if (!op.ok) return { ok: false, error: 'invalid_operation', reason: 'Unsupported add-on operation.',
		blockers: [ 'Unsupported add-on operation.' ] };

	let parsed = parse_selection(args, op.value);
	if (parsed.malformed)
		return { ok: false, error: 'invalid_ids', reason: parsed.blockers[0], blockers: parsed.blockers };
	if (length(parsed.blockers))
		return { ok: false, error: 'invalid_id', reason: parsed.blockers[0], blockers: parsed.blockers };
	if (length(parsed.ids) != 1)
		return { ok: false, error: 'unsupported',
			reason: 'Select one add-on at a time.',
			blockers: [ 'Select one add-on at a time.' ] };
	let id = parsed.ids[0];
	if (index(KNOWN_IDS, id) < 0)
		return { ok: false, error: 'invalid_id', reason: 'Unknown add-on.',
			blockers: [ 'Unknown add-on.' ] };
	if (op.value == 'remove' && index(OPTIONAL_IDS, id) < 0)
		return { ok: false, error: 'unsupported',
			reason: REMOVE_LIMIT_REASON,
			blockers: [ REMOVE_LIMIT_REASON ] };

	if (args?.confirm !== true)
		return { ok: false, error: 'confirmation_required',
			reason: 'Confirm the add-on change before applying.', blockers: [] };

	if (!access(LOCK_PARENT, 'w'))
		return { ok: false, error: 'permission',
			reason: 'Add-on operations are not permitted on this router.',
			blockers: [ 'Add-on operations are not permitted on this router.' ] };

	let job_id = new_job_id();
	let token = 'addon:' + pid() + ':' + job_id;
	if (!lock_acquire_or_recover(token))
		return { ok: false, error: 'busy',
			reason: 'Another add-on operation is in progress.',
			blockers: [ 'Another add-on operation is in progress.' ] };

	let cat2 = load_catalog();
	if (!cat2.ok) {
		lock_release(token);
		return { ok: false, error: 'install_unavailable', reason: cat2.reason,
			blockers: [ cat2.reason ] };
	}
	let selected = [];
	if (op.value != 'remove' && type(args?.optional) == 'array')
		for (let pkg in args.optional) if (type(pkg) == 'string') push(selected, pkg);
	let pre = apply_preflight_locked(cat2, id, op.value, selected);
	if (!pre.ok) {
		lock_release(token);
		return { ok: false, error: pre.error, reason: pre.reason, blockers: pre.blockers };
	}

	let def = pre.def;
	let verb = op.value == 'install' ? 'Install ' : op.value == 'remove' ? 'Remove ' : op.value == 'repair' ? 'Repair ' : 'Update ';
	let text = verb + def.name;
	let steps = [];
	if (pre.plan && length(pre.plan.missing)) {
		push(steps, { id: 'feeds', text: 'Refresh package feeds', status: 'pending', detail: null });
		push(steps, { id: 'packages', text: 'Install OpenWrt packages: ' + join(', ', pre.plan.missing), status: 'pending', detail: null });
	}
	push(steps, { id: id, text: text, status: 'pending', detail: null });
	let job = {
		schema: 1, id: job_id, kind: 'apply', operation: op.value,
		service: id, action: op.value, ids: [ id ], optional: selected,
		t0: time(), t1: null, done: false, ok: null, error: null, reason: null,
		blockers: [], warnings: [], steps: steps,
		result: null, pid: null, owner: token
	};
	cleanup_jobs();
	if (!write_job_record(job_id, job)) {
		lock_release(token);
		return { ok: false, error: 'storage', reason: 'Could not record the add-on job.',
			blockers: [ 'Could not record the add-on job.' ] };
	}
	if (!launch_job(job_id)) {
		let why = 'The add-on job could not be started.';
		finish_job(job, {
			ok: false, error: 'launch_failed', reason: why, blockers: [ why ], warnings: [],
			operation: op.value, ids: [ id ], applied: false,
			results: [ { id: id, action: op.value, ok: false, error: why } ]
		}, token);
		return { ok: false, error: 'launch_failed', reason: why, blockers: [ why ] };
	}
	return { ok: true, accepted: true, job: job_view(job) };
}

function run_apply_job(job) {
	let warnings = [];
	let id = job.service;
	let operation = job.operation;
	let step = null;
	if (type(job.steps) == 'array') {
		for (let st in job.steps) if (st && st.id == id) step = st;
		if (!step && length(job.steps)) step = job.steps[length(job.steps) - 1];
	}
	if (step) { step.status = 'running'; step.detail = null; }
	write_job_record(job.id, job);

	let cat = load_catalog();
	if (!cat.ok) {
		if (step) { step.status = 'failed'; step.detail = cat.reason; }
		finish_job(job, {
			ok: false, error: 'install_unavailable', reason: cat.reason,
			blockers: [ cat.reason ], warnings: [], operation: operation, ids: [ id ],
			applied: false, results: [ { id: id, action: operation, ok: false, error: cat.reason } ]
		}, job.owner);
		return;
	}
	if (lock_owner() != job.owner) {
		let why = 'Another add-on operation is in progress.';
		if (step) { step.status = 'failed'; step.detail = why; }
		finish_job(job, {
			ok: false, error: 'busy', reason: why, blockers: [ why ], warnings: [],
			operation: operation, ids: [ id ], applied: false,
			results: [ { id: id, action: operation, ok: false, error: why } ]
		}, null);
		return;
	}
	let sqm_lock = null;
	if (id == 'sqm' && operation == 'remove') {
		sqm_lock = sqm_config_lock();
		if (!sqm_lock) {
			let why = 'Another Smart Queue change is in progress. Try again.';
			if (step) { step.status = 'failed'; step.detail = why; }
			finish_job(job, {
				ok: false, error: 'busy', reason: why, blockers: [ why ], warnings: [],
				operation: operation, ids: [ id ], applied: false,
				results: [ { id: id, action: operation, ok: false, error: why } ]
			}, job.owner);
			return;
		}
	}
	let pre = apply_preflight_locked(cat, id, operation, job.optional);
	if (!pre.ok) {
		if (sqm_lock) sqm_lock.close();
		if (step) { step.status = 'failed'; step.detail = pre.reason; }
		finish_job(job, {
			ok: false, error: pre.error, reason: pre.reason, blockers: pre.blockers,
			warnings: [], operation: operation, ids: [ id ], applied: false,
			results: [ { id: id, action: operation, ok: false, error: pre.reason } ]
		}, job.owner);
		return;
	}
	let def = pre.def, entry = pre.entry, mgr = pre.mgr;
	let kind = mgr.kind == 'apk' ? 'apk' : 'ipk';
	let why = null, err = null;
	let parental_init = shq('/etc/init.d/easywrt-parental');
	let restore_parental = id == 'parental' &&
		(operation == 'remove' || (operation == 'repair' && kind == 'ipk')) &&
		sh(parental_init + ' enabled').rc == 0;
	let parental_lock = null, parental_lock_busy = false, parental_runtime = null;
	if (restore_parental && operation == 'remove') {
		let started = begin_parental_removal();
		if (!started.ok) parental_lock_busy = true;
		else { parental_lock = started.lock; parental_runtime = started.runtime; }
	} else if (restore_parental) {
		parental_runtime = read_parental_runtime();
	}
	let restore_parental_state = function() {
		let kept = restore_parental_runtime(parental_runtime);
		let started = sh(parental_init + ' enable').rc == 0 &&
			sh(shq('/usr/libexec/easywrt-parental') + ' start').rc == 0;
		return kept && started;
	};
	let fmt = operation != 'remove' ? entry[kind] : null;
	let av = fmt ? verify_artifact(fmt) : null;
	if (operation != 'remove' && !av.ok) {
		why = 'The ' + def.name + ' package file does not match the signed catalog.';
		err = 'blocked';
	}
	if (!why && operation != 'remove' && pre.plan && length(pre.plan.missing)) {
		let missing = pre.plan.missing;
		let feed_step = null, pkg_step = null;
		for (let st in (type(job.steps) == 'array' ? job.steps : [])) {
			if (st.id == 'feeds') feed_step = st;
			if (st.id == 'packages') pkg_step = st;
		}
		if (feed_step) { feed_step.status = 'running'; feed_step.detail = null; write_job_record(job.id, job); }
		let refresh = sh(shq(mgr.path) + ' update 2>&1');
		/* One bad feed fails the whole refresh; the others may still have the packages. */
		if (feed_step) {
			feed_step.status = 'ok';
			feed_step.detail = refresh.rc != 0 ? 'Some package feeds could not be refreshed.' : null;
		}
		if (pkg_step) { pkg_step.status = 'running'; pkg_step.detail = null; write_job_record(job.id, job); }
		let sim = package_simulate(mgr, missing);
		if (!sim.ok) {
			why = sim.blockers[0];
			err = 'blocked';
			if (pkg_step) { pkg_step.status = 'failed'; pkg_step.detail = why; }
		} else {
			let cmd = shq(mgr.path) + (mgr.kind == 'apk' ? ' add ' : ' install ') + join(' ', missing) + ' 2>&1';
			let r = sh(cmd);
			if (r.rc != 0) {
				why = 'The package manager could not install the OpenWrt packages needed by ' + def.name + '.';
				err = 'package_manager_failed';
				if (pkg_step) { pkg_step.status = 'failed'; pkg_step.detail = why; }
			} else {
				let failed = null;
				for (let pkg in missing) if (!package_state(mgr, pkg).installed) { failed = pkg; break; }
				if (failed) {
					why = 'Package ' + failed + ' did not install correctly.';
					err = 'postcondition_failed';
					if (pkg_step) { pkg_step.status = 'failed'; pkg_step.detail = why; }
				} else if (pkg_step) { pkg_step.status = 'ok'; pkg_step.detail = null; }
			}
		}
	}
	if (why) {
	} else if (operation != 'remove') {
		let av2 = av;
		if (!av2.ok) {
			why = 'The ' + def.name + ' package file does not match the signed catalog.';
			err = 'blocked';
		} else {
			let repairing = operation == 'repair' && package_state(mgr, def.pkg).installed;
			let cmd;
			if (mgr.kind == 'apk') {
				cmd = shq(mgr.path) + ' --no-network' +
					(operation == 'repair' ? ' --repositories-file /dev/null' : '') +
					' add --force-non-repository --allow-untrusted' +
					(repairing ? ' --force-reinstall' : '') + ' ' + shq(av.path) + ' 2>&1';
			} else {
				cmd = shq(mgr.path) + (repairing ? ' --force-reinstall install ' : ' install ') +
					shq(av.path) + ' 2>&1';
			}
			let r = sh(cmd);
			if (r.rc != 0) {
				let label = operation == 'install' ? 'install' : operation == 'update' ? 'update' : 'repair';
				why = 'The package manager could not ' + label + ' ' + def.name + '.';
				err = 'package_manager_failed';
			} else {
				let after = package_state(mgr, def.pkg);
				let integ = integration_files_state(def, false);
				if (!after.installed || after.version != entry.version || integ != 'all') {
					let label = operation == 'install' ? 'install' : operation == 'update' ? 'update' : 'repair';
					why = def.name + ' did not ' + label + ' correctly.';
					err = 'postcondition_failed';
				}
			}
		}
	} else if (id == 'parental' && parental_lock_busy) {
		why = 'Another parental controls change is in progress. Try again.';
		err = 'busy';
	} else if (id == 'parental' && sh(shq('/usr/libexec/easywrt-parental') + ' stop').rc != 0) {
		// APK does not abort deletion when a pre-deinstall hook fails.
		why = 'Could not stop parental controls. The add-on was not removed.';
		err = 'blocked';
	} else {
		let cmd = mgr.kind == 'apk'
			? shq(mgr.path) + ' del ' + shq(def.pkg) + ' 2>&1'
			: shq(mgr.path) + ' remove ' + shq(def.pkg) + ' 2>&1';
		let r = sh(cmd);
		if (r.rc != 0) {
			why = 'The package manager could not remove ' + def.name + '.';
			err = 'package_manager_failed';
		} else {
			let after = package_state(mgr, def.pkg);
			let integ = integration_files_state(def, true);
			if (after.installed || integ != 'none') {
				why = def.name + ' is still installed after removal.';
				err = 'postcondition_failed';
			} else if (id == 'parental' && index(r.out, 'EasyWRT: AdGuard Home could not be reached') >= 0)
				push(warnings, 'AdGuard Home could not be reached, so DNS filters may still apply. Delete its clients named easywrt-parental:* in AdGuard Home.');
		}
	}
	if (why) {
		if (sqm_lock) sqm_lock.close();
		if (restore_parental && !parental_lock_busy && package_state(mgr, def.pkg).installed) {
			let kept = restore_parental_runtime(parental_runtime);
			if (parental_lock) { parental_lock.close(); parental_lock = null; }
			let started = sh(parental_init + ' enable').rc == 0 &&
				sh(shq('/usr/libexec/easywrt-parental') + ' start').rc == 0;
			if (!kept || !started) {
				why += ' Parental controls could not be restarted. Check the saved schedules.';
				err = 'partial';
			}
		} else if (parental_lock) {
			parental_lock.close();
			parental_lock = null;
		}
		if (step) { step.status = 'failed'; step.detail = why; }
		finish_job(job, {
			ok: false, error: err, reason: why, blockers: [ why ], warnings: [],
			operation: operation, ids: [ id ], applied: false,
			results: [ { id: id, action: operation, ok: false, error: why } ]
		}, job.owner);
		return;
	}
	if (sqm_lock) sqm_lock.close();
	if (parental_lock) { parental_lock.close(); parental_lock = null; }
	if (restore_parental && operation == 'repair' &&
	    (!package_state(mgr, def.pkg).installed || !restore_parental_state())) {
		let msg = 'The package was repaired, but parental controls could not be restarted. Check the saved schedules.';
		if (step) { step.status = 'failed'; step.detail = msg; }
		finish_job(job, {
			ok: false, error: 'partial', reason: msg, blockers: [ msg ], warnings: [],
			operation: operation, ids: [ id ], applied: false,
			results: [ { id: id, action: operation, ok: false, error: msg } ]
		}, job.owner);
		return;
	}
	if (step) { step.status = 'ok'; step.detail = null; }
	/* History: add the Internet device to collectd now (best effort, no sample wait) */
	if (id == 'history' && operation != 'remove' && access(HISTORY_HOOK, 'r'))
		sh('ACTION=setup /bin/sh ' + shq(HISTORY_HOOK) + ' >/dev/null 2>&1');
	finish_job(job, {
		ok: true, error: null, reason: null, blockers: [], warnings: warnings,
		operation: operation, ids: [ id ], applied: true,
		results: [ { id: id, action: operation, ok: true } ]
	}, job.owner);
}

function feature_def(feature) {
	if (type(feature) != 'string') return null;
	for (let name in keys(FEATURES))
		if (name == feature) return FEATURES[name];
	return null;
}

function feature_steps(missing) {
	let text = length(missing)
		? 'Install missing packages: ' + join(', ', missing)
		: 'All required packages are installed.';
	return [
		{ id: 'feeds', text: 'Refresh package feeds', status: 'pending', detail: null },
		{ id: 'packages', text: text, status: 'pending', detail: null },
		{ id: 'reload', text: 'Clear LuCI caches and reload rpcd', status: 'pending', detail: null }
	];
}

function feature_reload_path(feature) {
	return JOB_DIR + '/feature-reload-' + feature;
}

function feature_reload_pending(feature) {
	return !!stat(feature_reload_path(feature));
}

function feature_set_reload_pending(feature, pending) {
	let path = feature_reload_path(feature);
	if (!pending) {
		if (stat(path)) unlink(path);
		return true;
	}
	if (!ensure_job_dir()) return false;
	return writefile(path, feature + '\n') != null;
}

function feature_preflight(feature, opts) {
	let def = feature_def(feature);
	if (!def) return null;
	let packages = def.packages;
	let mgr = manager();
	let missing = [];
	for (let pkg in packages) {
		let st = package_state(mgr, pkg);
		if (!st.installed) push(missing, pkg);
	}
	let pending_reload = feature_reload_pending(feature);
	let reload_only = pending_reload && length(missing) == 0;
	let blockers = [], warnings = [];
	let block = function(text) { add_blocker(blockers, text); };
	if (!mgr) block(NO_MANAGER_REASON);
	else if (!reload_only && !feature_feed_ready(mgr)) block('No trusted package feeds are configured.');
	if (!reload_only && !!stat(OFFLINE_FLAG)) block('Router is offline.');
	if (!reload_only && !access(WRITABLE_PATH, 'w')) block('Router storage is not writable.');
	if (!access(LOCK_PARENT, 'w')) block('Add-on operations are not permitted on this router.');
	if (!reload_only && manager_busy()) block('The package manager is busy.');
	if (update_busy()) block('An update is in progress.');
	if (!opts?.own_lock && operation_busy()) block('Another add-on operation is in progress.');
	if (!reload_only) {
		let storage = storage_path();
		let label = storage == STORAGE_PATH ? '/' + 'overlay' : 'the writable root';
		let ov = free_kb(storage);
		let tp = free_kb(TMP_PATH);
		if (ov == null) block('Free space on ' + label + ' could not be determined.');
		else if (ov < 4096) block('Not enough free space on ' + label + '.');
		if (tp == null) block('Free space on /tmp could not be determined.');
		else if (tp < 4096) block('Not enough free space on /tmp.');
	}
	let ok = length(blockers) == 0;
	let can_apply = ok && (length(missing) > 0 || pending_reload);
	let reason = length(blockers) ? blockers[0]
		: (length(missing) == 0 && !pending_reload ? 'All required packages are already installed.' : null);
	let package_info = [];
	for (let pkg in missing)
		push(package_info, { name: pkg, size_kb: package_size_kb(mgr, pkg) });
	return {
		ok: ok, feature: feature, name: def.name, packages: packages, missing: missing,
		package_info: package_info,
		blockers: blockers, warnings: warnings, can_apply: can_apply, reason: reason,
		steps: feature_steps(missing)
	};
}

function feature_review(args) {
	let feature = args?.feature;
	let def = feature_def(feature);
	if (!def)
		return { ok: false, error: 'unknown_feature', reason: 'Unknown feature.',
			blockers: [ 'Unknown feature.' ], can_apply: false };
	return feature_preflight(feature, { own_lock: false });
}

function feature_clear_cache() {
	let r1 = sh('rm -f ' + shq(TMP_PATH) + '/luci-indexcache* 2>/dev/null');
	let r2 = sh('rm -rf ' + shq(TMP_PATH) + '/luci-modulecache/* 2>/dev/null');
	return r1.rc == 0 && r2.rc == 0;
}

function feature_reload_rpcd() {
	if (!access(RPCD_INIT, 'x')) return { ok: true, reloaded: false };
	let r = sh(shq(RPCD_INIT) + ' reload >/dev/null 2>&1');
	return r.rc == 0 ? { ok: true, reloaded: true } : { ok: false, reloaded: false };
}

function start_feature_apply(args) {
	let feature = args?.feature;
	let def = feature_def(feature);
	if (!def)
		return { ok: false, error: 'unknown_feature', reason: 'Unknown feature.',
			blockers: [ 'Unknown feature.' ] };
	if (args?.confirm !== true)
		return { ok: false, error: 'confirmation_required',
			reason: 'Confirm the feature repair before applying.', blockers: [] };
	let pre = feature_preflight(feature, { own_lock: false });
	if (!pre.ok)
		return { ok: false, error: 'blocked', reason: pre.reason, blockers: pre.blockers };
	if (!pre.can_apply)
		return { ok: false, error: 'no_change', reason: pre.reason, blockers: [] };
	let job_id = new_job_id();
	let token = 'addon:' + pid() + ':' + job_id;
	if (!lock_acquire_or_recover(token))
		return { ok: false, error: 'busy',
			reason: 'Another add-on operation is in progress.',
			blockers: [ 'Another add-on operation is in progress.' ] };
	let pre2 = feature_preflight(feature, { own_lock: true });
	if (!pre2.ok) {
		lock_release(token);
		return { ok: false, error: 'blocked', reason: pre2.reason, blockers: pre2.blockers };
	}
	if (!pre2.can_apply) {
		lock_release(token);
		return { ok: false, error: 'no_change', reason: pre2.reason, blockers: [] };
	}
	let job = {
		schema: 1, id: job_id, kind: 'feature', operation: 'install', feature: feature,
		t0: time(), t1: null, done: false, ok: null, error: null, reason: null,
		blockers: [], warnings: pre2.warnings, steps: feature_steps(pre2.missing),
		result: null, pid: null, owner: token
	};
	cleanup_jobs();
	if (!write_job_record(job_id, job)) {
		lock_release(token);
		return { ok: false, error: 'storage', reason: 'Could not record the add-on job.',
			blockers: [ 'Could not record the add-on job.' ] };
	}
	if (!launch_job(job_id)) {
		let why = 'The add-on job could not be started.';
		finish_job(job, {
			ok: false, error: 'launch_failed', reason: why, blockers: [ why ], warnings: [],
			feature: feature, packages: [], applied: false, reloaded: false, results: []
		}, token);
		return { ok: false, error: 'launch_failed', reason: why, blockers: [ why ] };
	}
	return { ok: true, accepted: true, job: job_view(job) };
}

function feature_fail(job, error, reason, results, packages) {
	finish_job(job, {
		ok: false, error: error, reason: reason, blockers: [ reason ], warnings: [],
		feature: job.feature, packages: packages ?? [], applied: false, reloaded: false,
		results: results ?? []
	}, job.owner);
}

function run_feature_job(job) {
	let feature = job.feature;
	let def = feature_def(feature);
	if (!def) {
		feature_fail(job, 'unknown_feature', 'Unknown feature.', [], []);
		return;
	}
	if (lock_owner() != job.owner) {
		let why = 'Another add-on operation is in progress.';
		finish_job(job, {
			ok: false, error: 'busy', reason: why, blockers: [ why ], warnings: [],
			feature: feature, packages: [], applied: false, reloaded: false, results: []
		}, null);
		return;
	}
	let pre = feature_preflight(feature, { own_lock: true });
	if (!pre.ok) {
		feature_fail(job, 'blocked', pre.reason, [], []);
		return;
	}
	if (!pre.can_apply) {
		feature_fail(job, 'no_change', pre.reason, [], []);
		return;
	}
	let missing = pre.missing;
	let mgr = manager();
	let steps = feature_steps(missing);
	job.steps = steps;
	let feed_step = steps[0], install_step = steps[1], reload_step = steps[2];
	let results = [], installed = [];
	if (length(missing) > 0) {
		feed_step.status = 'running';
		write_job_record(job.id, job);
		let refresh = sh(shq(mgr.path) + ' update 2>&1');
		/* One bad or untrusted feed fails the whole refresh; the others may still have the packages. */
		feed_step.status = 'ok';
		feed_step.detail = refresh.rc != 0 ? 'Some package feeds could not be refreshed.' : null;
		let sim = package_simulate(mgr, missing);
		if (!sim.ok) {
			let why = sim.blockers[0] + (feed_step.detail ? ' ' + feed_step.detail : '');
			for (let pkg in missing)
				push(results, { id: pkg, package: pkg, action: 'install', ok: false, error: why });
			install_step.status = 'failed';
			install_step.detail = why;
			reload_step.status = 'pending';
			feature_fail(job, 'blocked', why, results, []);
			return;
		}
		install_step.status = 'running';
		write_job_record(job.id, job);
		let cmd = shq(mgr.path) + (mgr.kind == 'apk' ? ' add ' : ' install ') + join(' ', missing) + ' 2>&1';
		let r = sh(cmd);
		if (r.rc != 0) {
			let why = 'The package manager could not install the missing packages for ' + def.name + '.' +
				(feed_step.detail ? ' ' + feed_step.detail : '');
			for (let pkg in missing)
				push(results, { id: pkg, package: pkg, action: 'install', ok: false, error: why });
			install_step.status = 'failed';
			install_step.detail = why;
			reload_step.status = 'pending';
			feature_fail(job, 'package_manager_failed', why, results, []);
			return;
		}
		let failed = null;
		for (let pkg in missing) {
			let st = package_state(mgr, pkg);
			let ok = st.installed === true;
			if (ok) push(installed, pkg);
			else if (!failed) failed = pkg;
			push(results, { id: pkg, package: pkg, action: 'install', ok: ok,
				error: ok ? null : 'Package ' + pkg + ' did not install correctly.' });
		}
		if (failed) {
			let why = 'Package ' + failed + ' did not install correctly.';
			install_step.status = 'failed';
			install_step.detail = why;
			reload_step.status = 'pending';
			feature_fail(job, 'postcondition_failed', why, results, installed);
			return;
		}
		install_step.status = 'ok';
		install_step.detail = null;
	} else {
		feed_step.status = 'skipped';
		install_step.status = 'ok';
	}
	reload_step.status = 'running';
	write_job_record(job.id, job);
	if (!feature_clear_cache()) {
		let why = 'Could not clear LuCI caches after installing packages.';
		reload_step.status = 'failed';
		reload_step.detail = why;
		feature_set_reload_pending(feature, true);
		feature_fail(job, 'reload_failed', why, results, installed);
		return;
	}
	let rr = feature_reload_rpcd();
	if (!rr.ok) {
		let why = 'Could not reload rpcd after installing packages.';
		reload_step.status = 'failed';
		reload_step.detail = why;
		feature_set_reload_pending(feature, true);
		feature_fail(job, 'reload_failed', why, results, installed);
		return;
	}
	reload_step.status = 'ok';
	reload_step.detail = null;
	feature_set_reload_pending(feature, false);
	let warnings = feed_step.detail ? [ feed_step.detail ] : [];
	if (feature == 'history' && access(HISTORY_HOOK, 'r')) {
		let hr = sh('ACTION=setup /bin/sh ' + shq(HISTORY_HOOK) + ' 2>&1');
		if (hr.rc != 0) {
			let out = trim(hr.out ?? '');
			push(warnings, 'Traffic history setup hook failed (exit ' + hr.rc + ')' + (out ? ': ' + out : '.'));
		}
	}
	finish_job(job, {
		ok: true, error: null, reason: null, blockers: [], warnings: warnings,
		feature: feature, packages: installed, applied: true, reloaded: rr.reloaded,
		results: results
	}, job.owner);
}

function ap_trust_blocker() {
	let st = lstat(AP_TRUST_DIR);
	if (!st) return null;
	if (st.type != 'directory')
		return 'Managed AP trust data is present at /etc/easywrt-aps. Remove or revoke managed access points before removing Multi AP or Wi-Fi.';
	if (!access(AP_TRUST_DIR, 'r') || !access(AP_TRUST_DIR, 'x'))
		return 'Managed AP trust data at /etc/easywrt-aps could not be checked.';
	let entries = null;
	try { entries = lsdir(AP_TRUST_DIR); } catch (e) { entries = null; }
	if (entries == null)
		return 'Managed AP trust data at /etc/easywrt-aps could not be checked.';
	if (length(entries) > 0)
		return 'Managed AP trust data is present at /etc/easywrt-aps. Remove or revoke managed access points before removing Multi AP or Wi-Fi.';
	return null;
}

function ap_deploy_active() {
	let st = lstat(AP_CACHE_DIR);
	if (!st || st.type != 'directory') return null;
	let entries = null;
	try { entries = lsdir(AP_CACHE_DIR); } catch (e) { entries = null; }
	if (entries == null) return null;
	for (let name in entries)
		if (type(name) == 'string' && substr(name, 0, 5) == '.req-')
			return 'An access point deployment is in progress.';
	return null;
}

const NO_RADIOS_REASON = 'No local Wi-Fi radios were detected, so Single AP mode is unavailable. Use Router only or Multi AP with a wired router.';
const RADIO_UNKNOWN_REASON = 'Local Wi-Fi radios could not be checked, so Single AP mode is unavailable.';

function radio_evidence() {
	let wireless = CONFIG_DIR + '/wireless';
	let wst = stat(wireless);
	let wireless_seen = false;
	if (wst) {
		if (wst.type != 'file' || !access(wireless, 'r'))
			return { state: 'uncertain', reason: RADIO_UNKNOWN_REASON };
		let has_radio = false;
		try {
			let c = cursor(CONFIG_DIR);
			if (c.load('wireless') === false) return { state: 'uncertain', reason: RADIO_UNKNOWN_REASON };
			wireless_seen = true;
			c.foreach('wireless', 'wifi-device', (s) => { has_radio = true; });
		} catch (e) {
			return { state: 'uncertain', reason: RADIO_UNKNOWN_REASON };
		}
		if (has_radio) return { state: 'present', reason: null };
	}
	let bst = stat(BOARD_JSON);
	if (bst) {
		if (bst.type != 'file' || !access(BOARD_JSON, 'r'))
			return { state: 'uncertain', reason: RADIO_UNKNOWN_REASON };
		let raw = null;
		try { raw = readfile(BOARD_JSON, 262144); } catch (e) { raw = null; }
		if (raw == null) return { state: 'uncertain', reason: RADIO_UNKNOWN_REASON };
		let doc = null;
		try { doc = json(raw); } catch (e) { doc = null; }
		if (type(doc) != 'object') return { state: 'uncertain', reason: RADIO_UNKNOWN_REASON };
		if ('wifi' in doc) {
			let w = doc.wifi;
			if (type(w) == 'object' && length(keys(w)) > 0) return { state: 'present', reason: null };
			if (type(w) == 'array' && length(w) > 0) return { state: 'present', reason: null };
			return { state: 'absent', reason: NO_RADIOS_REASON };
		}
		if (wireless_seen) return { state: 'absent', reason: NO_RADIOS_REASON };
		return { state: 'uncertain', reason: RADIO_UNKNOWN_REASON };
	}
	if (wireless_seen) return { state: 'absent', reason: NO_RADIOS_REASON };
	return { state: 'uncertain', reason: RADIO_UNKNOWN_REASON };
}

function radio_blocker_for(target) {
	if (target != 'single') return null;
	let ev = radio_evidence();
	return ev.state == 'present' ? null : ev.reason;
}

function mode_plan(current, target) {
	let install_ids = [], remove_ids = [];
	if (current == 'router' && target == 'single') install_ids = [ 'wifi' ];
	else if (current == 'router' && target == 'multiap') install_ids = [ 'wifi', 'multiap' ];
	else if (current == 'single' && target == 'multiap') install_ids = [ 'multiap' ];
	else if (current == 'multiap' && target == 'single') remove_ids = [ 'multiap' ];
	else if (current == 'multiap' && target == 'router') remove_ids = [ 'multiap', 'wifi' ];
	else if (current == 'single' && target == 'router') remove_ids = [ 'wifi' ];
	return { install_ids: install_ids, remove_ids: remove_ids };
}

function inspect_mode(mgr) {
	let out = {
		mgr: mgr,
		known: false,
		current: null,
		wifi_installed: false,
		multiap_installed: false,
		uncertain: false,
		broken: false,
		inconsistent: false,
		wifi_reason: null,
		multiap_reason: null
	};
	if (!mgr) return out;
	let m = package_state(mgr, 'easywrt-multiap');
	let w = package_state(mgr, 'easywrt-wifi');
	if (m.unknown === true || w.unknown === true) {
		out.uncertain = true;
		return out;
	}
	out.known = true;
	out.multiap_installed = !!m.installed;
	out.wifi_installed = !!w.installed;
	out.current = m.installed ? 'multiap' : (w.installed ? 'single' : 'router');
	let cm = consistency(addon_def('multiap'), mgr);
	let cw = consistency(addon_def('wifi'), mgr);
	if (cm.broken) { out.broken = true; out.multiap_reason = cm.reason; }
	if (cw.broken) { out.broken = true; out.wifi_reason = cw.reason; }
	if (m.installed && !w.installed) out.inconsistent = true;
	return out;
}

function build_mode_items(plan, inspect) {
	let items = [];
	for (let id in [ 'wifi', 'multiap' ]) {
		let def = addon_def(id);
		let installed = id == 'wifi' ? inspect.wifi_installed : inspect.multiap_installed;
		let action = 'keep', reason = installed ? 'Already installed.' : 'Not selected.';
		if (index(plan.install_ids, id) >= 0) { action = 'install'; reason = null; }
		else if (index(plan.remove_ids, id) >= 0) { action = 'remove'; reason = null; }
		push(items, { id: id, name: def.name, action: action, reason: reason });
	}
	return items;
}

function mode_blockers(cat, plan, inspect, opts) {
	let blockers = [], warnings = [];
	let block = function(text) { add_blocker(blockers, text); };
	let mgr = manager();

	if (!mgr) block(NO_MANAGER_REASON);
	if (!access(WRITABLE_PATH, 'w')) block('Router storage is not writable.');
	if (stat(OFFLINE_FLAG)) block('Router is offline.');
	if (!access(LOCK_PARENT, 'w')) block('Add-on operations are not permitted on this router.');
	if (manager_busy()) block('The package manager is busy.');
	if (!opts?.own_lock && operation_busy()) block('Another add-on operation is in progress.');
	if (update_busy()) block('An update is in progress.');
	if (inspect.uncertain) block('Package state is unavailable while the package manager is busy.');
	if (inspect.broken) {
		if (inspect.multiap_reason) block(inspect.multiap_reason);
		if (inspect.wifi_reason) block(inspect.wifi_reason);
	}
	if (inspect.inconsistent)
		block('Multi AP is installed without Wi-Fi. Repair the installed packages before changing mode.');
	let radio_why = radio_blocker_for(opts?.target);
	if (radio_why) block(radio_why);

	if (length(plan.remove_ids)) {
		let ap = ap_trust_blocker();
		if (ap) block(ap);
		if (speedtest_active()) block('A speed test is running.');
		let aj = ap_deploy_active();
		if (aj) block(aj);
	}

	if (!mgr || !cat || cat.ok !== true) return { blockers: blockers, warnings: warnings };
	let doc = cat.doc;
	let core = package_state(mgr, RECOVERY_PKG);
	if (core.unknown === true) block('Package state is unavailable while the package manager is busy.');
	else if (!core.installed || !core.version)
		block('EasyWRT core ' + doc.core + ' is required.');
	else if (core.version != doc.core)
		block('This catalog requires EasyWRT core ' + doc.core + '; installed ' + core.version + '.');

	let kind = mgr.kind == 'apk' ? 'apk' : 'ipk';
	let rec = doc.recovery[kind];
	if (!rec) block('A compatible recovery package is unavailable.');
	else if (rec.arch != 'all') block('The recovery package architecture is not compatible with this router.');
	else {
		let rv = verify_artifact(rec);
		if (!rv.ok) block(rv.code == 'missing'
			? 'A compatible recovery package is unavailable.'
			: 'The recovery package does not match the signed catalog.');
	}

	let planned = {}, removed = {};
	for (let id in plan.install_ids) planned[addon_def(id).pkg] = true;
	for (let id in plan.remove_ids) removed[addon_def(id).pkg] = true;

	let involved = [];
	for (let id in plan.install_ids) push(involved, id);
	for (let id in plan.remove_ids) push(involved, id);

	for (let id in involved) {
		let def = addon_def(id);
		let entry = doc.packages[id];
		if (!entry) { block(NOT_IN_CATALOG_REASON); continue; }
		let fmt = entry[kind];
		if (!fmt) block('No compatible package format is available for this router.');
		else if (fmt.arch != 'all') block('The package architecture is not compatible with this router.');
		else {
			let av = verify_artifact(fmt);
			if (!av.ok) block(av.code == 'missing'
				? 'The ' + def.name + ' package file is unavailable.'
				: 'The ' + def.name + ' package file does not match the signed catalog.');
		}
		if (index(plan.install_ids, id) >= 0) {
			for (let dep in entry.depends) {
				if (planned[dep]) continue;
				let ds = package_state(mgr, dep);
				if (ds.unknown === true) block('Package state is unavailable while the package manager is busy.');
				else if (!ds.installed) block('Missing dependency: ' + dep + '.');
			}
			for (let dep_id in def.dependencies) {
				let dd = addon_def(dep_id);
				if (!dd || planned[dd.pkg]) continue;
				let ds = package_state(mgr, dd.pkg);
				if (ds.unknown === true) block('Package state is unavailable while the package manager is busy.');
				else if (!ds.installed) block('Missing dependency: ' + dd.pkg + '.');
			}
		}
		if (index(plan.remove_ids, id) >= 0) {
			for (let other in ADDONS) {
				if (other.id == id || index(other.dependencies, id) < 0) continue;
				if (removed[other.pkg]) continue;
				let oc = consistency(other, mgr);
				if (oc.installed)
					block(other.name + ' depends on ' + def.name + '. Remove ' + other.name + ' first.');
			}
			for (let oid in keys(doc.packages)) {
				if (oid == id) continue;
				let oe = doc.packages[oid];
				if (index(oe.depends, def.pkg) < 0 || removed[oe.package]) continue;
				let ds = package_state(mgr, oe.package);
				if (ds.installed) {
					let od = addon_def(oid);
					let oname = od ? od.name : oe.package;
					block(oname + ' depends on ' + def.name + '. Remove ' + oname + ' first.');
				}
			}
		}
	}

	if (length(plan.install_ids)) {
		let items = [];
		for (let id in plan.install_ids) {
			let def = addon_def(id);
			let entry = doc.packages[id];
			if (entry) push(items, { def: def, entry: entry });
		}
		if (length(items))
			for (let b in space_blockers(cat, items, mgr)) block(b);
	}
	return { blockers: blockers, warnings: warnings };
}

function mode_review(args) {
	let target = args?.mode;
	let blockers = [], warnings = [];
	let mgr = manager();
	let inspect = inspect_mode(mgr);
	let current = inspect.current;
	let valid = type(target) == 'string' && index(MODE_VALUES, target) >= 0;
	if (!valid) {
		let reason = 'Unknown mode.';
		return {
			ok: false, current: current, target: null, items: [], install_ids: [], remove_ids: [],
			blockers: [ reason ], warnings: warnings, can_apply: false, reason: reason, operation: 'mode'
		};
	}
	let radio_why = radio_blocker_for(target);
	if (radio_why) add_blocker(blockers, radio_why);
	let plan = inspect.known ? mode_plan(current, target) : { install_ids: [], remove_ids: [] };
	let items = build_mode_items(plan, inspect);
	if (inspect.known && current == target && length(blockers) == 0) {
		let reason = 'Already in ' + MODE_TITLES[target] + ' mode.';
		return {
			ok: true, current: current, target: target, items: items, install_ids: [], remove_ids: [],
			blockers: [], warnings: warnings, can_apply: false, reason: reason, operation: 'mode'
		};
	}
	let cat = load_catalog();
	if (cat.ok !== true) add_blocker(blockers, cat.reason);
	let pre = mode_blockers(cat, plan, inspect, { own_lock: false, target: target });
	for (let b in pre.blockers) add_blocker(blockers, b);
	for (let w in pre.warnings) add_blocker(warnings, w);
	let can_apply = cat.ok === true && inspect.known && length(blockers) == 0 &&
		(length(plan.install_ids) + length(plan.remove_ids) > 0);
	let reason = length(blockers) ? blockers[0] : (can_apply ? null : 'No mode change is needed.');
	if (length(plan.remove_ids) && length(blockers) == 0)
		push(warnings, 'Existing Wi-Fi and network configuration is kept.');
	return {
		ok: length(blockers) == 0, current: current, target: target, items: items,
		install_ids: plan.install_ids, remove_ids: plan.remove_ids, blockers: blockers,
		warnings: warnings, can_apply: can_apply, reason: reason, operation: 'mode'
	};
}

function start_mode_apply(args) {
	let target = args?.mode;
	if (type(target) != 'string' || index(MODE_VALUES, target) < 0) {
		let reason = 'Unknown mode.';
		return { ok: false, error: 'invalid_mode', reason: reason, blockers: [ reason ],
			warnings: [], mode: null, applied: false };
	}
	if (args?.confirm !== true) {
		let reason = 'Confirm the mode change before applying.';
		return { ok: false, error: 'confirmation_required', reason: reason, blockers: [],
			warnings: [], mode: target, applied: false };
	}
	if (!access(LOCK_PARENT, 'w')) {
		let reason = 'Add-on operations are not permitted on this router.';
		return { ok: false, error: 'permission', reason: reason, blockers: [ reason ],
			warnings: [], mode: target, applied: false };
	}
	let cat = load_catalog();
	if (cat.ok !== true) {
		return { ok: false, error: 'install_unavailable', reason: cat.reason,
			blockers: [ cat.reason ], warnings: [], mode: target, applied: false };
	}
	let job_id = new_job_id();
	let token = 'addon:' + pid() + ':' + job_id;
	if (!lock_acquire_or_recover(token)) {
		let reason = 'Another add-on operation is in progress.';
		return { ok: false, error: 'busy', reason: reason, blockers: [ reason ],
			warnings: [], mode: target, applied: false };
	}
	let cat2 = load_catalog();
	if (cat2.ok !== true) {
		lock_release(token);
		return { ok: false, error: 'install_unavailable', reason: cat2.reason,
			blockers: [ cat2.reason ], warnings: [], mode: target, applied: false };
	}
	let radio_why = radio_blocker_for(target);
	if (radio_why) {
		lock_release(token);
		return { ok: false, error: 'blocked', reason: radio_why, blockers: [ radio_why ],
			warnings: [], mode: target, applied: false };
	}
	let mgr = manager();
	let inspect = inspect_mode(mgr);
	let current = inspect.current;
	if (inspect.known && current == target) {
		lock_release(token);
		let reason = 'Already in ' + MODE_TITLES[target] + ' mode.';
		return { ok: false, error: 'no_change', reason: reason, blockers: [],
			warnings: [], mode: target, applied: false };
	}
	let plan = inspect.known ? mode_plan(current, target) : { install_ids: [], remove_ids: [] };
	let pre = mode_blockers(cat2, plan, inspect, { own_lock: true, target: target });
	if (length(pre.blockers)) {
		lock_release(token);
		return { ok: false, error: 'blocked', reason: pre.blockers[0], blockers: pre.blockers,
			warnings: pre.warnings, mode: target, applied: false };
	}
	if (!mgr || (length(plan.install_ids) == 0 && length(plan.remove_ids) == 0)) {
		lock_release(token);
		let reason = 'No mode change is needed.';
		return { ok: false, error: 'no_change', reason: reason, blockers: [],
			warnings: pre.warnings, mode: target, applied: false };
	}

	let steps = [];
	for (let id in plan.install_ids) {
		let def = addon_def(id);
		push(steps, { id: id, text: 'Install ' + def.name, status: 'pending', detail: null });
	}
	for (let id in plan.remove_ids) {
		let def = addon_def(id);
		push(steps, { id: id, text: 'Remove ' + def.name, status: 'pending', detail: null });
	}
	let job = {
		schema: 1, id: job_id, kind: 'mode', operation: 'mode',
		service: null, action: target, mode: target, current: current,
		ids: [ ...plan.install_ids, ...plan.remove_ids ],
		t0: time(), t1: null, done: false, ok: null, error: null, reason: null,
		blockers: [], warnings: pre.warnings, steps: steps, result: null,
		pid: null, owner: token
	};
	cleanup_jobs();
	if (!write_job_record(job_id, job)) {
		lock_release(token);
		return { ok: false, error: 'storage', reason: 'Could not record the add-on job.',
			blockers: [ 'Could not record the add-on job.' ], warnings: [],
			mode: target, applied: false };
	}
	if (!launch_job(job_id)) {
		let why = 'The add-on job could not be started.';
		finish_job(job, {
			ok: false, error: 'launch_failed', reason: why, blockers: [ why ], warnings: [],
			mode: target, applied: false, current: current, results: []
		}, token);
		return { ok: false, error: 'launch_failed', reason: why, blockers: [ why ],
			warnings: [], mode: target, applied: false };
	}
	return { ok: true, accepted: true, job: job_view(job) };
}

function run_mode_job(job) {
	let target = job.mode;
	let cat = load_catalog();
	if (cat.ok !== true) {
		finish_job(job, {
			ok: false, error: 'install_unavailable', reason: cat.reason,
			blockers: [ cat.reason ], warnings: [], mode: target,
			applied: false, current: null, results: []
		}, job.owner);
		return;
	}
	if (lock_owner() != job.owner) {
		let why = 'Another add-on operation is in progress.';
		finish_job(job, {
			ok: false, error: 'busy', reason: why, blockers: [ why ], warnings: [],
			mode: target, applied: false, current: null, results: []
		}, null);
		return;
	}
	let mgr = manager();
	let inspect = inspect_mode(mgr);
	let current = inspect.current;
	if (inspect.known && current == target) {
		let reason = 'Already in ' + MODE_TITLES[target] + ' mode.';
		finish_job(job, {
			ok: false, error: 'no_change', reason: reason, blockers: [], warnings: [],
			mode: target, applied: false, current: current, results: []
		}, job.owner);
		return;
	}
	let plan = inspect.known ? mode_plan(current, target) : { install_ids: [], remove_ids: [] };
	let pre = mode_blockers(cat, plan, inspect, { own_lock: true, target: target });
	if (length(pre.blockers)) {
		finish_job(job, {
			ok: false, error: 'blocked', reason: pre.blockers[0], blockers: pre.blockers,
			warnings: pre.warnings, mode: target, applied: false, current: current, results: []
		}, job.owner);
		return;
	}
	if (!mgr || (length(plan.install_ids) == 0 && length(plan.remove_ids) == 0)) {
		let reason = 'No mode change is needed.';
		finish_job(job, {
			ok: false, error: 'no_change', reason: reason, blockers: [], warnings: pre.warnings,
			mode: target, applied: false, current: current, results: []
		}, job.owner);
		return;
	}
	let steps = [];
	for (let id in plan.install_ids) {
		let def = addon_def(id);
		push(steps, { id: id, action: 'install', text: 'Install ' + def.name, status: 'pending', detail: null });
	}
	for (let id in plan.remove_ids) {
		let def = addon_def(id);
		push(steps, { id: id, action: 'remove', text: 'Remove ' + def.name, status: 'pending', detail: null });
	}
	job.steps = steps;
	job.ids = [ ...plan.install_ids, ...plan.remove_ids ];
	job.current = current;
	write_job_record(job.id, job);

	let kind = mgr.kind == 'apk' ? 'apk' : 'ipk';
	let results = [], failure = null;
	for (let step in steps) {
		step.status = 'running';
		write_job_record(job.id, job);
		let def = addon_def(step.id);
		let entry = cat.doc.packages[step.id];
		if (!def || !entry) {
			failure = { error: 'blocked', reason: NOT_IN_CATALOG_REASON };
			push(results, { id: step.id, action: step.action, ok: false, error: NOT_IN_CATALOG_REASON });
			step.status = 'failed'; step.detail = NOT_IN_CATALOG_REASON;
			write_job_record(job.id, job);
			break;
		}
		let why = null, err = null;
		if (step.action == 'install') {
			let av = verify_artifact(entry[kind]);
			if (!av.ok) {
				why = 'The ' + def.name + ' package file does not match the signed catalog.';
				err = 'blocked';
			} else {
				let cmd = mgr.kind == 'apk'
					? shq(mgr.path) + ' --no-network add --force-non-repository --allow-untrusted ' + shq(av.path) + ' 2>&1'
					: shq(mgr.path) + ' install ' + shq(av.path) + ' 2>&1';
				let r = sh(cmd);
				if (r.rc != 0) {
					why = 'The package manager could not install ' + def.name + '.';
					err = 'package_manager_failed';
				} else {
					let after = package_state(mgr, def.pkg);
					let integ = integration_files_state(def, false);
					if (!after.installed || after.version != entry.version || integ != 'all') {
						why = def.name + ' did not install correctly.';
						err = 'postcondition_failed';
					}
				}
			}
		} else {
			let cmd = mgr.kind == 'apk'
				? shq(mgr.path) + ' del ' + shq(def.pkg) + ' 2>&1'
				: shq(mgr.path) + ' remove ' + shq(def.pkg) + ' 2>&1';
			let r = sh(cmd);
			if (r.rc != 0) {
				why = 'The package manager could not remove ' + def.name + '.';
				err = 'package_manager_failed';
			} else {
				let after = package_state(mgr, def.pkg);
				let integ = integration_files_state(def, true);
				if (after.installed || integ != 'none') {
					why = def.name + ' is still installed after removal.';
					err = 'postcondition_failed';
				}
			}
		}
		if (why) {
			push(results, { id: step.id, action: step.action, ok: false, error: why });
			step.status = 'failed'; step.detail = why;
			write_job_record(job.id, job);
			failure = { error: err, reason: why };
			break;
		}
		push(results, { id: step.id, action: step.action, ok: true });
		step.status = 'ok'; step.detail = null;
		write_job_record(job.id, job);
	}

	let final_inspect = inspect_mode(mgr);
	let final_mode = final_inspect.current;
	if (failure) {
		finish_job(job, {
			ok: false, error: failure.error, reason: failure.reason,
			blockers: [ failure.reason ], warnings: pre.warnings, mode: target,
			applied: false, current: final_mode, results: results
		}, job.owner);
		return;
	}
	if (final_mode != target) {
		let why = 'The router did not reach ' + MODE_TITLES[target] + ' mode.';
		finish_job(job, {
			ok: false, error: 'postcondition_failed', reason: why,
			blockers: [ why ], warnings: pre.warnings, mode: target,
			applied: false, current: final_mode, results: results
		}, job.owner);
		return;
	}
	finish_job(job, {
		ok: true, error: null, reason: null, blockers: [], warnings: pre.warnings,
		mode: target, applied: true, current: final_mode, results: results
	}, job.owner);
}

function lazy_module(name) {
	// loadstring keeps the optional import lazy and avoids ucode's runtime
	// import() export misbinding for modules that import other modules.
	try {
		let load = loadstring("import * as mod from '" + name + "'; return mod;");
		if (type(load) != 'function') return null;
		let mod = load();
		return type(mod) == 'object' ? mod : null;
	} catch (e) {}
	return null;
}

function service_module(service) {
	if (service == 'adguard') return lazy_module('cortex.adguard_lifecycle');
	if (service == 'usteer') return lazy_module('cortex.usteer_lifecycle');
	return null;
}

function service_label(service) {
	return service == 'adguard' ? 'AdGuard Home' : service == 'usteer' ? 'uSteer' : 'Service';
}

function service_unavailable(service, with_blockers) {
	let reason = service_label(service) + ' lifecycle is unavailable.';
	let out = { ok: false, error: 'unavailable', reason: reason };
	if (with_blockers) out.blockers = [ reason ];
	return out;
}

function valid_service_name(service) {
	return type(service) == 'string' && index(SERVICE_NAMES, service) >= 0;
}

function valid_service_choice(service, action, choice) {
	let allowed = service == 'adguard' ? ADGUARD_CHOICES[action] : service == 'usteer' ? USTEER_CHOICES[action] : null;
	return type(allowed) == 'array' && index(allowed, choice) >= 0;
}

function validate_service_call(args) {
	let service = args?.service;
	if (!valid_service_name(service))
		return { ok: false, error: 'invalid_service', reason: 'Unknown service.', blockers: [ 'Unknown service.' ] };
	let action = args?.action;
	if (type(action) != 'string' || index(SERVICE_ACTIONS[service], action) < 0)
		return { ok: false, error: 'invalid_action', reason: 'Unknown action.', blockers: [ 'Unknown action.' ] };
	let choice = args?.choice;
	if (choice == null || choice === '') choice = null;
	else if (type(choice) != 'string' || !valid_service_choice(service, action, choice))
		return { ok: false, error: 'invalid_choice', reason: 'Unknown ownership choice.', blockers: [ 'Unknown ownership choice.' ] };
	let raw = args?.options;
	if (raw == null) raw = {};
	if (type(raw) != 'object')
		return { ok: false, error: 'invalid_options', reason: 'Invalid options.', blockers: [ 'Invalid options.' ] };
	let allowed = SERVICE_OPTION_KEYS[service]?.[action] ?? [];
	let options = {};
	for (let k in keys(raw)) {
		if (index(allowed, k) < 0)
			return { ok: false, error: 'invalid_options', reason: 'Unsupported option: ' + substr('' + k, 0, 32) + '.',
				blockers: [ 'Unsupported option: ' + substr('' + k, 0, 32) + '.' ] };
		let v = raw[k];
		if (k == 'confirm_purge' || k == 'confirm_coordination' || k == 'purge' || k == 'fallback') {
			if (type(v) != 'bool')
				return { ok: false, error: 'invalid_options', reason: 'Option ' + k + ' must be true or false.',
					blockers: [ 'Option ' + k + ' must be true or false.' ] };
		} else if (k == 'snapshot') {
			if (type(v) != 'string' || !match(v, SNAPSHOT_RE))
				return { ok: false, error: 'invalid_options', reason: 'Invalid snapshot.', blockers: [ 'Invalid snapshot.' ] };
		} else if (k == 'network') {
			if (type(v) != 'string' || length(v) < 1 || length(v) > 64 || match(v, /[\r\n\t]/))
				return { ok: false, error: 'invalid_options', reason: 'Invalid network name.', blockers: [ 'Invalid network name.' ] };
		} else if (k == 'neighbors' || k == 'transitions') {
			if (type(v) != 'bool')
				return { ok: false, error: 'invalid_options', reason: 'Option ' + k + ' must be true or false.',
					blockers: [ 'Option ' + k + ' must be true or false.' ] };
		} else if (k == 'settings') {
			if (type(v) != 'object')
				return { ok: false, error: 'invalid_options', reason: 'Invalid steering settings.',
					blockers: [ 'Invalid steering settings.' ] };
			let clean = {};
			for (let sk in keys(v)) {
				let sv = v[sk];
				if (type(sv) == 'int') sv = sprintf('%d', sv);
				if (type(sv) != 'string' || !match(sv, /^-?[0-9]{1,8}$/))
					return { ok: false, error: 'invalid_options', reason: 'Invalid steering setting value.',
						blockers: [ 'Invalid steering setting value.' ] };
				if (sk == 'local_mode') {
					if (sv != '0' && sv != '1')
						return { ok: false, error: 'invalid_options', reason: 'Invalid local mode.',
							blockers: [ 'Invalid local mode.' ] };
				} else {
					let range = USTEER_SETTING_RANGES[sk];
					if (!range)
						return { ok: false, error: 'invalid_options', reason: 'Unsupported steering setting.',
							blockers: [ 'Unsupported steering setting.' ] };
					let n = +sv;
					if (!(n >= range[0] && n <= range[1]))
						return { ok: false, error: 'invalid_options', reason: 'Steering setting out of range.',
							blockers: [ 'Steering setting out of range.' ] };
					if (sk == 'band_steering_interval' && n != 0 && n < 5000)
						return { ok: false, error: 'invalid_options', reason: 'Steering setting out of range.',
							blockers: [ 'Steering setting out of range.' ] };
				}
				clean[sk] = sv;
			}
			options[k] = clean;
			continue;
		} else {
			return { ok: false, error: 'invalid_options', reason: 'Unsupported option: ' + k + '.',
				blockers: [ 'Unsupported option: ' + k + '.' ] };
		}
		options[k] = v;
	}
	return { ok: true, service: service, action: action, choice: choice, options: options };
}

function latest_service_job(service) {
	let entries = null;
	try { entries = lsdir(JOB_DIR); } catch (e) { entries = null; }
	if (entries == null) return null;
	let best = null;
	for (let name in entries) {
		if (type(name) != 'string' || !match(name, /^[a-z0-9][a-z0-9-]{0,63}\.json$/)) continue;
		let id = substr(name, 0, length(name) - 5);
		let job = read_job_record(id);
		if (!job || job.kind != 'service' || job.service != service) continue;
		if (!best || (job.t0 ?? 0) > (best.t0 ?? 0) || ((job.t0 ?? 0) == (best.t0 ?? 0) && job.id > best.id))
			best = job;
	}
	return best ? job_view(best) : null;
}

function service_state(args) {
	let service = args?.service;
	if (!valid_service_name(service)) return { ok: false, error: 'invalid_service', reason: 'Unknown service.' };
	let mod = service_module(service);
	if (!mod || type(mod.detect) != 'function') return service_unavailable(service, false);
	let det = null;
	try { det = mod.detect(); } catch (e) { det = null; }
	if (type(det) != 'object') return service_unavailable(service, false);
	let tx = null;
	let own = lazy_module('cortex.service_ownership');
	if (own && type(own.read_tx) == 'function') tx = own.read_tx(service);
	let snaps = [];
	if (own && type(own.list_snapshots) == 'function') {
		try { snaps = own.list_snapshots(service) ?? []; } catch (e) { snaps = []; }
	}
	let out = { ok: true };
	for (let k in keys(det)) out[k] = det[k];
	out.service = service;
	out.ownership = det.ownership ?? null;
	out.detected = det.detected ?? null;
	out.ready = det.ready === true;
	out.setup = det.setup === true;
	out.transaction = tx;
	out.snapshots = snaps;
	out.job = latest_service_job(service);
	return out;
}

function service_review(args) {
	let v = validate_service_call(args);
	if (!v.ok) return { ok: false, error: v.error, reason: v.reason, blockers: v.blockers };
	let mod = service_module(v.service);
	if (!mod || type(mod.review) != 'function') return service_unavailable(v.service, true);
	let plan = null;
	try { plan = mod.review(v.action, v.choice, v.options); } catch (e) { plan = null; }
	if (type(plan) != 'object') return service_unavailable(v.service, true);
	let out = {};
	for (let k in keys(plan)) out[k] = plan[k];
	out.service = v.service;
	return out;
}

function service_review_steps(pre) {
	let steps = [];
	let raw = type(pre?.steps) == 'array' ? pre.steps : [];
	let i = 0;
	for (let s in raw) {
		i++;
		if (type(s) == 'object' && s) {
			let id = type(s.action) == 'string' ? s.action : (type(s.id) == 'string' ? s.id : ('step-' + i));
			let text = type(s.detail) == 'string' && s.detail ? s.detail
				: (type(s.text) == 'string' && s.text ? s.text : id);
			push(steps, { id: id, text: text, status: 'pending', detail: null });
		} else if (type(s) == 'string') {
			push(steps, { id: 'step-' + i, text: s, status: 'pending', detail: null });
		}
	}
	return steps;
}

function normalize_service_result_steps(out, previous_steps) {
	let steps = [];
	let raw = type(out?.steps) == 'array' ? out.steps : [];
	let i = 0, failed = false;
	for (let s in raw) {
		i++;
		if (type(s) == 'object' && s) {
			let id = type(s.action) == 'string' ? s.action : (type(s.id) == 'string' ? s.id : ('step-' + i));
			let text = type(s.detail) == 'string' && s.detail ? s.detail
				: (type(s.text) == 'string' && s.text ? s.text : id);
			let status = s.ok === true ? 'ok' : (s.ok === false ? 'failed'
				: (type(s.status) == 'string' ? s.status : 'ok'));
			if (status == 'failed') failed = true;
			push(steps, { id: id, text: text, status: status,
				detail: type(s.detail) == 'string' ? s.detail : null });
		} else if (type(s) == 'string') {
			push(steps, { id: 'step-' + i, text: s, status: 'ok', detail: null });
		}
	}
	if (out?.ok !== true && !failed) {
		let why = out?.reason || out?.error || 'Request failed.';
		push(steps, { id: 'failed', text: why, status: 'failed', detail: out?.reason ?? null });
	}
	if (out?.ok === true && length(steps) == 0 && type(previous_steps) == 'array') {
		for (let s in previous_steps) {
			if (type(s) == 'object' && s)
				push(steps, { id: s.id, text: s.text, status: 'ok', detail: null });
		}
	}
	return steps;
}

function service_apply(args) {
	let v = validate_service_call(args);
	if (!v.ok) return { ok: false, error: v.error, reason: v.reason, blockers: v.blockers };
	let mod = service_module(v.service);
	if (!mod || type(mod.review) != 'function' || type(mod.apply) != 'function')
		return service_unavailable(v.service, true);
	if (args?.confirm !== true)
		return { ok: false, error: 'confirmation_required',
			reason: 'Confirm this change before applying.', blockers: [] };
	if (!access(LOCK_PARENT, 'w'))
		return { ok: false, error: 'permission',
			reason: 'Add-on operations are not permitted on this router.',
			blockers: [ 'Add-on operations are not permitted on this router.' ] };
	let pre = null;
	try { pre = mod.review(v.action, v.choice, v.options); } catch (e) { pre = null; }
	if (type(pre) != 'object') return service_unavailable(v.service, true);
	if (pre.ok !== true || pre.can_apply !== true) {
		let err = pre.error ?? (pre.ok === true ? 'no_change' : 'blocked');
		let reason = pre.reason ?? (type(pre.blockers) == 'array' && length(pre.blockers)
			? pre.blockers[0] : 'Request is blocked.');
		return { ok: false, error: err, reason: reason,
			blockers: type(pre.blockers) == 'array' ? pre.blockers : [] };
	}
	let job_id = new_job_id();
	let token = 'addon:' + pid() + ':' + job_id;
	if (!lock_acquire_or_recover(token))
		return { ok: false, error: 'busy',
			reason: 'Another add-on operation is in progress.',
			blockers: [ 'Another add-on operation is in progress.' ] };
	let pre2 = null;
	try { pre2 = mod.review(v.action, v.choice, v.options); } catch (e) { pre2 = null; }
	if (type(pre2) != 'object') {
		lock_release(token);
		return service_unavailable(v.service, true);
	}
	if (pre2.ok !== true || pre2.can_apply !== true) {
		lock_release(token);
		let err = pre2.error ?? (pre2.ok === true ? 'no_change' : 'blocked');
		let reason = pre2.reason ?? (type(pre2.blockers) == 'array' && length(pre2.blockers)
			? pre2.blockers[0] : 'Request is blocked.');
		return { ok: false, error: err, reason: reason,
			blockers: type(pre2.blockers) == 'array' ? pre2.blockers : [] };
	}
	let job = {
		schema: 1, id: job_id, kind: 'service', operation: v.action,
		service: v.service, action: v.action, choice: v.choice, options: v.options,
		t0: time(), t1: null, done: false, ok: null, error: null, reason: null,
		blockers: [], warnings: type(pre2.warnings) == 'array' ? pre2.warnings : [],
		steps: service_review_steps(pre2), result: null, pid: null, owner: token
	};
	cleanup_jobs();
	if (!write_job_record(job_id, job)) {
		lock_release(token);
		return { ok: false, error: 'storage', reason: 'Could not record the add-on job.',
			blockers: [ 'Could not record the add-on job.' ] };
	}
	if (!launch_job(job_id)) {
		let why = 'The add-on job could not be started.';
		finish_job(job, {
			ok: false, error: 'launch_failed', reason: why, blockers: [ why ], warnings: [],
			service: v.service, action: v.action, choice: v.choice, partial: false,
			ownership: null, result: null, dns: null, steps: []
		}, token);
		return { ok: false, error: 'launch_failed', reason: why, blockers: [ why ] };
	}
	return { ok: true, accepted: true, job: job_view(job) };
}

function run_service_job(job) {
	let service = job.service;
	let action = job.action;
	let choice = job.choice ?? null;
	let mod = service_module(service);
	if (!mod || type(mod.apply) != 'function') {
		let reason = service_label(service) + ' lifecycle is unavailable.';
		finish_job(job, {
			ok: false, error: 'unavailable', reason: reason, blockers: [ reason ],
			warnings: [], service: service, action: action, choice: choice,
			partial: false, ownership: null, result: null, dns: null, steps: []
		}, job.owner);
		return;
	}
	if (lock_owner() != job.owner) {
		let why = 'Another add-on operation is in progress.';
		finish_job(job, {
			ok: false, error: 'busy', reason: why, blockers: [ why ], warnings: [],
			service: service, action: action, choice: choice, partial: false,
			ownership: null, result: null, dns: null, steps: []
		}, null);
		return;
	}
	for (let st in (type(job.steps) == 'array' ? job.steps : []))
		if (type(st) == 'object' && st) st.status = 'running';
	write_job_record(job.id, job);
	let opts = type(job.options) == 'object' && job.options ? job.options : {};
	let apply_opts = {};
	for (let k in keys(opts)) {
		if (k == 'confirm' || k == 'confirm_purge') continue;
		apply_opts[k] = opts[k];
	}
	apply_opts.confirm = true;
	let purge_requested = action == 'purge' ||
		(service == 'usteer' && action == 'remove' && opts.purge === true);
	if (opts.confirm_purge === true && purge_requested) apply_opts.confirm_purge = true;
	let out = null;
	try { out = mod.apply(action, choice, apply_opts); } catch (e) {
		out = { ok: false, error: 'internal', reason: 'Request failed.', blockers: [],
			warnings: [], steps: [], partial: false, ownership: null, result: null, dns: null };
	}
	if (type(out) != 'object') {
		out = { ok: false, error: 'internal', reason: 'Request failed.', blockers: [],
			warnings: [], steps: [], partial: false, ownership: null, result: null, dns: null };
	}
	let previous = type(job.steps) == 'array' ? job.steps : [];
	job.steps = normalize_service_result_steps(out, previous);
	let terminal = {};
	for (let k in [ 'cleanup', 'cleanup_failed', 'was_running', 'snapshot',
		'account_changed', 'plan', 'verify', 'rollback', 'changed' ])
		if (out[k] != null) terminal[k] = out[k];
	terminal.ok = out.ok === true;
	terminal.error = terminal.ok ? null : (out.error ?? 'failed');
	terminal.reason = terminal.ok ? null : (out.reason ?? terminal.error);
	terminal.blockers = terminal.ok ? [] : (type(out.blockers) == 'array' ? out.blockers : []);
	terminal.warnings = type(out.warnings) == 'array' ? out.warnings : [];
	terminal.service = service;
	terminal.action = action;
	terminal.choice = choice;
	terminal.partial = out.partial === true;
	terminal.ownership = out.ownership ?? null;
	terminal.result = out.result ?? null;
	terminal.dns = out.dns ?? null;
	terminal.steps = type(out.steps) == 'array' ? out.steps : [];
	if (out.recovery != null) {
		let safe = safe_recovery(out.recovery);
		if (safe != null) terminal.recovery = safe;
		else delete terminal.recovery;
	}
	finish_job(job, terminal, job.owner);
}

function run_addon_job(id) {
	if (!valid_job_id(id)) return;
	let job = read_job_record(id);
	if (!job || job.id != id || job.done === true) return;
	let self = +pid();
	if (job.pid && +job.pid != self && job_pid_alive(+job.pid)) return;
	let old = job.owner;
	let token = 'addon:' + self + ':' + id;
	let owner = lock_owner();
	let same_job_owner = function(who) {
		return type(who) == 'string' && match(who, /^addon:[0-9]+:/) != null &&
			substr(who, length(who) - length(id) - 1) == ':' + id;
	};
	if (owner == old) {
		if (!lock_handoff(old, token)) {
			let cur = lock_owner();
			if (cur != token) {
				if (same_job_owner(cur)) return;
				job.done = true; job.ok = false; job.error = 'running';
				job.reason = 'Another package operation is in progress.';
				job.t1 = time(); job.result = {
					ok: false, error: 'running',
					reason: 'Another package operation is in progress.',
					blockers: [ 'Another package operation is in progress.' ],
					warnings: [], results: []
				};
				write_job_record(id, job);
				return;
			}
		}
	} else if (owner != token) {
		if (same_job_owner(owner)) return;
		if (!lock_acquire_or_recover(token)) {
			if (same_job_owner(lock_owner())) return;
			job.done = true; job.ok = false; job.error = 'running';
			job.reason = 'Another package operation is in progress.';
			job.t1 = time(); job.result = {
				ok: false, error: 'running',
				reason: 'Another package operation is in progress.',
				blockers: [ 'Another package operation is in progress.' ],
				warnings: [], results: []
			};
			write_job_record(id, job);
			return;
		}
	}
	let claimed = lock_with_guard(() => {
		let cur = read_job_record(id);
		if (!cur || cur.id != id || cur.done === true) return { ok: false };
		let stopped = job_stopped_reason(cur);
		if (stopped) {
			cur.done = true;
			cur.ok = false;
			cur.error = 'stopped';
			cur.reason = stopped;
			write_job_record(id, cur);
			return { ok: false };
		}
		if (lock_owner() != token) return { ok: false };
		cur.owner = token;
		cur.pid = self;
		cur.started = time();
		if (!write_job_record(id, cur)) return { ok: false };
		return { ok: true, job: cur };
	});
	if (type(claimed) != 'object' || !claimed || claimed.ok !== true) {
		lock_release(token);
		return;
	}
	job = claimed.job;
	try {
		if (job.kind == 'apply') run_apply_job(job);
		else if (job.kind == 'mode') run_mode_job(job);
		else if (job.kind == 'service') run_service_job(job);
		else if (job.kind == 'feature') run_feature_job(job);
		else finish_job(job, {
			ok: false, error: 'internal', reason: 'The add-on job stopped unexpectedly.',
			blockers: [ 'The add-on job stopped unexpectedly.' ], warnings: [], results: []
		}, token);
	} catch (e) {
		if (!job.done) finish_job(job, {
			ok: false, error: 'internal', reason: 'The add-on job stopped unexpectedly.',
			blockers: [ 'The add-on job stopped unexpectedly.' ], warnings: [], results: []
		}, token);
		else lock_release(token);
	}
}

function read_onboarding() {
	try {
		let c = cursor(CONFIG_DIR);
		let s = c.get_all('easywrt', 'onboarding');
		if (type(s) != 'object') return { state: 'none', step: null, mode: null, addons: [] };
		let state = s.state;
		if (type(state) != 'string' || index(STATE_VALUES, state) < 0)
			return { state: 'none', step: null, mode: null, addons: [] };
		if (state == 'complete' || state == 'skipped')
			return { state: state, step: null, mode: null, addons: [] };

		let step = null;
		if (type(s.step) == 'int') {
			if (s.step >= 1 && s.step <= 9) step = s.step;
		} else if (type(s.step) == 'string' && match(trim(s.step), /^[1-9]$/)) {
			step = int(trim(s.step), 10);
		}

		let mode = type(s.mode) == 'string' && index(MODE_VALUES, s.mode) >= 0 ? s.mode : null;
		let addons = [], raw = s.addons;
		if (type(raw) == 'string') raw = [ raw ];
		if (type(raw) == 'array') {
			for (let value in raw)
				if (optional_id(value) && index(addons, value) < 0) push(addons, value);
		}
		return { state: state, step: step, mode: mode, addons: addons };
	} catch (e) {
		return { state: 'none', step: null, mode: null, addons: [] };
	}
}

function valid_step(value) {
	if (value == null || value === '' || value === -1) return { ok: true, value: null };
	if (type(value) != 'int' || value < 1 || value > 9) return { ok: false };
	return { ok: true, value: value };
}

function valid_mode(value) {
	if (value == null || value === '') return { ok: true, value: null };
	if (type(value) != 'string' || index(MODE_VALUES, value) < 0) return { ok: false };
	return { ok: true, value: value };
}

function valid_addons(value) {
	if (value == null) return { ok: true, value: [] };
	if (type(value) != 'array') return { ok: false };
	let out = [];
	for (let item in value) {
		if (!optional_id(item)) return { ok: false };
		if (index(out, item) < 0) push(out, item);
	}
	return { ok: true, value: out };
}

function has_arg(args, key) {
	return type(args) == 'object' && key in args;
}

function onboarding_save(args) {
	let state = args?.state;
	if (type(state) != 'string' || index(STATE_VALUES, state) < 0)
		return { ok: false, error: 'invalid' };

	let existing = read_onboarding();
	let step = valid_step(args?.step);
	let mode = valid_mode(args?.mode);
	let addons = valid_addons(args?.addons);
	if (!step.ok || !mode.ok || !addons.ok) return { ok: false, error: 'invalid' };

	// rpcd fills omitted step with -1; omitted fields preserve saved progress
	// instead of writing a sentinel or erasing the draft.
	let keepStep = !has_arg(args, 'step') || args?.step === -1;
	let keepMode = !has_arg(args, 'mode') || args?.mode === '';
	let keepAddons = !has_arg(args, 'addons');
	let nextStep = keepStep ? existing.step : step.value;
	let nextMode = keepMode ? existing.mode : mode.value;
	let nextAddons = keepAddons ? existing.addons : addons.value;

	try {
		let c = cursor(CONFIG_DIR);
		if (c.get('easywrt', 'onboarding') != null)
			c.delete('easywrt', 'onboarding');
		if (!c.set('easywrt', 'onboarding', 'onboarding'))
			return { ok: false, error: 'save' };
		if (!c.set('easywrt', 'onboarding', 'state', state))
			return { ok: false, error: 'save' };

		if (state == 'pending' || state == 'in_progress') {
			if (nextStep != null && !c.set('easywrt', 'onboarding', 'step', sprintf('%d', nextStep)))
				return { ok: false, error: 'save' };
			if (nextMode != null && !c.set('easywrt', 'onboarding', 'mode', nextMode))
				return { ok: false, error: 'save' };
			if (length(nextAddons) && !c.set('easywrt', 'onboarding', 'addons', nextAddons))
				return { ok: false, error: 'save' };
		}
		if (!c.commit('easywrt')) return { ok: false, error: 'save' };
		return { ok: true, onboarding: read_onboarding() };
	} catch (e) {
		return { ok: false, error: 'save' };
	}
}

function scoped_service_review(service, args) {
	return service_review({ service: service, action: args?.action, choice: args?.choice, options: args?.options });
}

function scoped_service_apply(service, args) {
	return service_apply({ service: service, action: args?.action, choice: args?.choice,
		options: args?.options, confirm: args?.confirm });
}

const methods = {
	inventory: { call: function() { return build_inventory(); } },
	review: {
		args: { ids: [], operation: '' },
		call: function(req) { return review(req.args); }
	},
	apply: {
		args: { ids: [], operation: '', confirm: false, optional: [] },
		call: function(req) { return start_apply(req.args); }
	},
	mode_review: {
		args: { mode: '' },
		call: function(req) { return mode_review(req.args); }
	},
	mode_apply: {
		args: { mode: '', confirm: false },
		call: function(req) { return start_mode_apply(req.args); }
	},
	job_status: {
		args: { id: '' },
		call: function(req) { return job_status(req.args); }
	},
	feature_review: {
		args: { feature: '' },
		call: function(req) { return feature_review(req.args); }
	},
	feature_apply: {
		args: { feature: '', confirm: false },
		call: function(req) { return start_feature_apply(req.args); }
	},
	service_state: {
		args: { service: '' },
		call: function(req) { return service_state(req.args); }
	},
	service_review: {
		args: { service: '', action: '', choice: '', options: {} },
		call: function(req) { return service_review(req.args); }
	},
	service_apply: {
		args: { service: '', action: '', choice: '', options: {}, confirm: false },
		call: function(req) { return service_apply(req.args); }
	},
	adguard_service_state: {
		call: function() { return service_state({ service: 'adguard' }); }
	},
	adguard_service_review: {
		args: { action: '', choice: '', options: {} },
		call: function(req) { return scoped_service_review('adguard', req.args); }
	},
	adguard_service_apply: {
		args: { action: '', choice: '', options: {}, confirm: false },
		call: function(req) { return scoped_service_apply('adguard', req.args); }
	},
	adguard_job_status: {
		args: { id: '' },
		call: function(req) { return job_status(req.args, 'adguard'); }
	},
	usteer_service_state: {
		call: function() { return service_state({ service: 'usteer' }); }
	},
	usteer_service_review: {
		args: { action: '', choice: '', options: {} },
		call: function(req) { return scoped_service_review('usteer', req.args); }
	},
	usteer_service_apply: {
		args: { action: '', choice: '', options: {}, confirm: false },
		call: function(req) { return scoped_service_apply('usteer', req.args); }
	},
	usteer_job_status: {
		args: { id: '' },
		call: function(req) { return job_status(req.args, 'usteer'); }
	},
	onboarding: { call: function() { return read_onboarding(); } },
	onboarding_save: {
		args: { state: '', step: -1, mode: '', addons: [] },
		call: function(req) { return onboarding_save(req.args); }
	}
};

if (type(global.ARGV) == 'array' && length(global.ARGV) == 2 && global.ARGV[0] == '__run_job') {
	run_addon_job(global.ARGV[1]);
	exit(0);
}

return { 'easywrt.addons': methods };
