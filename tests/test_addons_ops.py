"""Verified signed pilot catalog and safe Speed Test install/remove RPC."""
import atexit
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
SHARE = ROOT / 'overlay/usr/share'
def _supports_lazy_import(path):
    try:
        result = subprocess.run(
            [str(path), '-L', str(path.parent / '*.so'), '-e', "let x = import('fs');"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        return result.returncode == 0
    except Exception:
        return False


BINS = [p for p in sorted((ROOT / '.work').glob('ctest*/ucode'))
        if p.is_file() and _supports_lazy_import(p)]
if ucode := shutil.which('ucode'):
    if Path(ucode) not in BINS and _supports_lazy_import(Path(ucode)):
        BINS.append(Path(ucode))

FAKE_UCI = r'''
function parse_uci_text(text) {
	let sections = [], current = null;
	for (let raw in split(text, '\n')) {
		let line = trim(raw);
		if (!line || substr(line, 0, 1) == '#') continue;
		let tokens = [], i = 0, n = length(line);
		while (i < n) {
			while (i < n && (substr(line, i, 1) == ' ' || substr(line, i, 1) == '\t')) i++;
			if (i >= n || substr(line, i, 1) == '#') break;
			let ch = substr(line, i, 1);
			if (ch == "'" || ch == '"') {
				let quote = ch, buf = '';
				i++;
				while (i < n && substr(line, i, 1) != quote) {
					if (substr(line, i, 1) == '\\' && i + 1 < n) i++;
					buf += substr(line, i, 1);
					i++;
				}
				if (i >= n) return null;
				i++;
				push(tokens, buf);
			} else {
				let start = i;
				while (i < n && substr(line, i, 1) != ' ' && substr(line, i, 1) != '\t' && substr(line, i, 1) != '#') i++;
				push(tokens, substr(line, start, i - start));
			}
		}
		if (length(tokens) == 0) continue;
		if (tokens[0] == 'config') {
			if (length(tokens) < 2 || length(tokens) > 3) return null;
			current = { '.type': tokens[1], '.name': length(tokens) == 3 ? tokens[2] : sprintf('cfg%02d', length(sections)) };
			push(sections, current);
		} else if (tokens[0] == 'option') {
			if (!current || length(tokens) != 3) return null;
			current[tokens[1]] = tokens[2];
		} else return null;
	}
	return sections;
}
function cursor(dir) {
	let real = require('fs');
	let path = dir + '/easywrt';
	let loaded = {};
	function parse() {
		let sections = [], cur = null;
		let text = real.readfile(path) ?? '';
		for (let raw in split(text, '\n')) {
			let line = trim(raw);
			if (!line || substr(line, 0, 1) == '#') continue;
			let m = match(line, /^config\s+([^ \t]+)/);
			if (m) {
				let n = match(line, /^config\s+[^ \t]+\s+'([^']*)'/);
				cur = { type: m[1], name: n ? n[1] : '', items: [] };
				push(sections, cur);
				continue;
			}
			m = match(line, /^(option|list)\s+([^ \t]+)\s+'([^']*)'$/);
			if (m && cur) push(cur.items, { kind: m[1], key: m[2], val: m[3] });
		}
		return sections;
	}
	function find(sections, name) {
		for (let s in sections) if (s.name == name) return s;
		return null;
	}
	function save(sections) {
		let out = '';
		for (let s in sections) {
			out += "config " + s.type + " '" + s.name + "'\n";
			for (let it in s.items)
				out += "\t" + it.kind + " " + it.key + " '" + it.val + "'\n";
			out += '\n';
		}
		return real.writefile(path, out);
	}
	return {
		load: function(name) {
			let text = null;
			try { text = real.readfile(dir + '/' + name); } catch (e) { text = null; }
			if (text == null) return false;
			let sections = parse_uci_text(text);
			if (sections == null) return false;
			loaded[name] = sections;
			return true;
		},
		foreach: function(name, type, cb) {
			let sections = loaded[name];
			if (sections == null) return;
			for (let s in sections)
				if (s['.type'] == type) cb(s);
		},
		get_all: function(conf, section) {
			let s = find(parse(), section);
			if (!s) return null;
			let out = {};
			for (let it in s.items) {
				if (it.kind == 'list') {
					if (type(out[it.key]) != 'array') out[it.key] = [];
					push(out[it.key], it.val);
				} else out[it.key] = it.val;
			}
			return out;
		},
		get: function(conf, section) {
			let s = find(parse(), section);
			return s ? s.type : null;
		},
		set: function(conf, section, key, value) {
			let sections = parse(), s = find(sections, section);
			if (value == null) {
				if (!s) {
					s = { type: key, name: section, items: [] };
					push(sections, s);
				} else s.type = key;
				save(sections);
				return true;
			}
			if (!s) return null;
			let kept = [];
			for (let it in s.items) if (it.key != key) push(kept, it);
			s.items = kept;
			if (type(value) == 'array') {
				for (let v in value) push(s.items, { kind: 'list', key: key, val: '' + v });
			} else {
				push(s.items, { kind: 'option', key: key, val: '' + value });
			}
			save(sections);
			return true;
		},
		delete: function(conf, section) {
			let sections = parse(), kept = [];
			for (let s in sections) if (s.name != section) push(kept, s);
			save(kept);
			return true;
		},
		commit: function(conf) { return true; }
	};
}
'''

FAKE_USIGN = r'''#!/bin/sh
if [ "$1" != "-V" ]; then exit 2; fi
shift
meta=; pub=; sig=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -m) if [ "$#" -ge 2 ]; then meta=$2; shift 2; else shift; fi ;;
    -p) if [ "$#" -ge 2 ]; then pub=$2; shift 2; else shift; fi ;;
    -x) if [ "$#" -ge 2 ]; then sig=$2; shift 2; else shift; fi ;;
    *) shift ;;
  esac
done
if [ -z "$meta" ] || [ -z "$pub" ] || [ -z "$sig" ]; then exit 1; fi
if [ ! -r "$meta" ] || [ ! -r "$pub" ] || [ ! -r "$sig" ]; then exit 1; fi
if command -v sha256sum >/dev/null 2>&1; then
  hash=$(cat "$pub" "$meta" | sha256sum) || exit 1
elif command -v shasum >/dev/null 2>&1; then
  hash=$(cat "$pub" "$meta" | shasum -a 256) || exit 1
else
  exit 1
fi
hash=${hash%% *}
actual=
IFS= read -r actual < "$sig" || [ -n "$actual" ] || exit 1
[ "$actual" = "sig:$hash" ]
'''


_SHARED_TOOLS = Path(tempfile.mkdtemp(prefix='easywrt-addons-tools-'))
atexit.register(shutil.rmtree, _SHARED_TOOLS, ignore_errors=True)
_SHARED_TOOL = _SHARED_TOOLS / 'tool'
_usign_body = FAKE_USIGN.split('\n', 1)[1]
_SHARED_TOOL.write_text(f'''#!/bin/sh
NAME=${{0##*/}}
DQ='"'
if [ "$NAME" = "usign" ]; then
{_usign_body}
  exit $?
fi
TMP=${{0%/bin/*}}
if [ "$NAME" = "df" ]; then
  CALLS="$TMP/calls.log"
  printf '%s\\n' "$*" >> "$CALLS"
  if [ "$#" -ne 2 ] || [ "$1" != "-Pk" ]; then exit 2; fi
  read storage dtmp droot < "$TMP/df-config"
  if [ "$2" = "$TMP/overlay-dir" ]; then avail=$storage
  elif [ "$2" = "/" ]; then avail=$droot
  else avail=$dtmp
  fi
  printf 'Filesystem     1024-blocks    Used Available Capacity Mounted on\\n'
  printf 'overlayfs       1000000   %s   %s  50%% /\\n' "$((500000 - avail))" "$avail"
  exit 0
fi
KIND=$NAME
CALLS="$TMP/calls.log"
STATE="$TMP/packages.json"
CONTROL="$TMP/control.json"
log_call() {{ printf '%s\\n' "$*" >> "$CALLS"; }}
version_of() {{
  state_line=
  if [ -r "$STATE" ]; then IFS= read -r state_line < "$STATE" 2>/dev/null || true; fi
  [ -n "$state_line" ] || return 1
  pat="\\"$1\\": \\""
  case "$state_line" in
    *"$pat"*) rest=${{state_line#*"$pat"}}; printf '%s\\n' "${{rest%%$DQ*}}"; return 0 ;;
  esac
  return 1
}}
control_flag() {{
  ctl_line=
  if [ -r "$CONTROL" ]; then IFS= read -r ctl_line < "$CONTROL" 2>/dev/null || true; fi
  q='"'
  case "$ctl_line" in *"$q$1$q: true"*|*"$q$1$q:true"*) return 0 ;; esac
  return 1
}}
if [ "$KIND" = "apk" ]; then
  if [ "$1" = "info" ]; then
    log_call "$@"
    if [ "$2" = "-s" ]; then printf 'installed size:\n512 KiB\n'; exit 0; fi
    if [ "$#" -lt 3 ] || {{ [ "$2" != "-e" ] && [ "$2" != "-v" ]; }}; then exit 2; fi
    pkg=$3
    ver=$(version_of "$pkg") || exit 1
    if [ "$2" = "-e" ]; then
      printf '%s\\n' "$pkg"
    elif control_flag apk_verbose; then
      printf 'Name: %s\\nVersion: %s\\nDescription: verbose output from apk-tools 3\\n' "$pkg" "$ver"
    else
      printf '%s-%s\\n' "$pkg" "$ver"
    fi
    exit 0
  fi
  if [ "$1" = "list" ] && [ "$2" = "-I" ] && [ "$#" -eq 3 ]; then
    log_call "$@"
    pkg=$3
    ver=$(version_of "$pkg") || exit 0
    printf '%s-%s noarch {{%s}} [installed]\\n' "$pkg" "$ver" "$pkg"
    exit 0
  fi
else
  if [ "$1" = "status" ] && [ "$#" -eq 2 ]; then
    log_call "$@"
    pkg=$2
    if ver=$(version_of "$pkg"); then
      printf 'Package: %s\\nVersion: %s\\nStatus: install user installed\\n' "$pkg" "$ver"
    else
      printf 'Package: %s\\nStatus: deinstall ok config-files\\n' "$pkg"
    fi
    exit 0
  fi
fi
exec {shlex.quote(sys.executable)} "$TMP/manager-$KIND.py" "$@"
''')
_SHARED_TOOL.chmod(0o700)


ADDON_PACKAGES = {
    'speedtest': 'easywrt-addon-speedtest',
    'adguard': 'easywrt-addon-adguard',
    'usteer': 'easywrt-addon-usteer',
    'wifi': 'easywrt-wifi',
    'multiap': 'easywrt-multiap',
    'traffic': 'easywrt-addon-traffic',
    'latency': 'easywrt-addon-latency',
    'clientid': 'easywrt-addon-clientid',
    'chanai': 'easywrt-addon-chanai',
    'dns-activity': 'easywrt-addon-dns-activity',
    'history': 'easywrt-addon-history',
    'analytics': 'easywrt-addon-analytics',
    'cloud': 'easywrt-addon-cloud',
    'storage': 'easywrt-addon-storage',
    'sqm': 'easywrt-addon-sqm',
    'parental': 'easywrt-addon-parental',
    'vpn': 'easywrt-addon-vpn',
    'multiwan': 'easywrt-addon-multiwan',
    'notify': 'easywrt-addon-notify',
    'admins': 'easywrt-addon-admins',
}
ADDON_DEPENDS = {
    'speedtest': ['luci-theme-easywrt'],
    'adguard': ['luci-theme-easywrt'],
    'usteer': ['luci-theme-easywrt', 'easywrt-wifi'],
    'wifi': ['luci-theme-easywrt'],
    'multiap': ['luci-theme-easywrt', 'easywrt-wifi'],
    'traffic': ['luci-theme-easywrt'],
    'latency': ['luci-theme-easywrt'],
    'clientid': ['luci-theme-easywrt'],
    'chanai': ['luci-theme-easywrt', 'easywrt-wifi'],
    'dns-activity': ['luci-theme-easywrt'],
    'history': ['luci-theme-easywrt'],
    'analytics': ['luci-theme-easywrt'],
    'cloud': ['luci-theme-easywrt', 'easywrt-addon-storage'],
    'storage': ['luci-theme-easywrt'],
    'sqm': ['luci-theme-easywrt'],
    'parental': ['luci-theme-easywrt'],
    'vpn': ['luci-theme-easywrt'],
    'multiwan': ['luci-theme-easywrt'],
    'notify': ['luci-theme-easywrt'],
    'admins': ['luci-theme-easywrt'],
}


class Fixture:
    def __init__(self, tmp):
        self.tmp = tmp
        self.www = tmp / 'www'
        self.rpcd = tmp / 'rpcd'
        self.config = tmp / 'config'
        self.config.mkdir(parents=True, exist_ok=True)
        self.bin = tmp / 'bin'
        self.bin.mkdir(parents=True, exist_ok=True)
        self.calls = tmp / 'calls.log'
        self.mutated = tmp / 'mutated.log'
        self.state = tmp / 'packages.json'
        self.control = tmp / 'control.json'
        self.offline = tmp / 'offline-flag'
        self.overlay = tmp / 'overlay-dir'
        self.overlay.mkdir(parents=True, exist_ok=True)
        self.tmpdir = tmp / 'tmp-dir'
        self.tmpdir.mkdir(parents=True, exist_ok=True)
        self.adguard_config = tmp / 'adguardhome.yaml'
        self.adguard_init = tmp / 'adguardhome-init'
        self.adguard_bin = tmp / 'AdGuardHome'
        self.usteer_config = tmp / 'usteer-config'
        self.usteer_init = tmp / 'usteer-init'
        self.usteer_bin = tmp / 'usteer-bin'
        self.ownership_state = tmp / 'service-ownership.json'
        self.transactions = tmp / 'transactions'
        self.dawn_config = self.config / 'dawn'
        self.adguard_access = tmp / 'easywrt-protection/access.json'
        self.adguard_lock = tmp / 'easywrt-protection/.account-lock'
        self.catalog = tmp / 'addons-catalog.json'
        self.catalog_sig = tmp / 'addons-catalog.json.sig'
        self.pubkey = tmp / 'addons.pub'
        self.addons_dir = tmp / 'addons'
        self.addons_dir.mkdir(parents=True, exist_ok=True)
        self.lock_parent = tmp / 'lock'
        self.lock_parent.mkdir(parents=True, exist_ok=True)
        self.lock_dir = self.lock_parent / 'easywrt-addons.lock'
        self.opkg_lock = tmp / 'opkg.lock'
        self.apk_lock = tmp / 'apk.lock'
        self.apk_db = tmp / 'apk-installed'
        self.opkg_db = tmp / 'opkg-status'
        self.pmc = self.bin / 'package-manager-call'
        self.update_job = tmp / 'update-job.json'
        self.jobs_dir = tmp / 'addons-jobs'
        self.job_helper = tmp / 'job-helper'
        self.proc = tmp / 'proc'
        self.proc_locks = tmp / 'proc-locks'
        self.board_json = tmp / 'board.json'
        self.speedtest_run = tmp / 'cortex-speedtest'
        self.speedtest_status = self.speedtest_run / 'status.json'
        self.speedtest_pid = self.speedtest_run / 'pid'
        self.apk = self.bin / 'apk'
        self.opkg = self.bin / 'opkg'
        self.df = self.bin / 'df'
        self.usign = self.bin / 'usign'
        self.missing = self.bin / 'missing'
        self.usign.symlink_to(_SHARED_TOOL)
        self.etc = tmp / 'etc'
        self.feed_apk = self.etc / 'apk/repositories'
        self.feed_apk_dir = self.etc / 'apk/repositories.d'
        self.feed_opkg = self.etc / 'opkg/distfeeds.conf'
        self.usr_share = tmp / 'usr/share'
        self.usr_libexec = tmp / 'usr/libexec'
        self.usr_lib = tmp / 'usr/lib'
        self.sbin = tmp / 'usr/sbin'
        self.integration_files = [
            self.etc / 'config/cortex-speedtest',
            self.etc / 'init.d/cortex-speedtest',
            self.sbin / 'cortex-speedtest',
            self.rpcd / 'acl.d/cortex-speedtest.json',
            self.rpcd / 'ucode/cortex-speedtest.uc',
            self.usr_share / 'ucode/cortex/speedtest.uc',
            self.www / 'cortex/speedtest.js',
        ]
        self.adguard_files = [
            self.usr_libexec / 'easywrt-adguard-account',
            self.usr_share / 'luci/menu.d/easywrt-adguard.json',
            self.www / 'view/cortex/set/protection.js',
            self.rpcd / 'acl.d/easywrt-protection.json',
            self.rpcd / 'ucode/easywrt-protection.uc',
            self.usr_share / 'ucode/cortex/adguard_lifecycle.uc',
            self.usr_share / 'ucode/cortex/blocking.uc',
            self.usr_share / 'ucode/cortex/dns_lifecycle.uc',
        ]
        self.usteer_files = [
            self.usr_share / 'luci/menu.d/easywrt-usteer.json',
            self.rpcd / 'acl.d/easywrt-profiles.json',
            self.rpcd / 'ucode/easywrt-usteer.uc',
            self.usr_share / 'ucode/cortex/usteer_lifecycle.uc',
            self.www / 'cortex/profiles.js',
            self.www / 'cortex/steering-form.css',
            self.www / 'view/cortex/set/profiles.js',
        ]
        self.wifi_files = [
            self.config / 'easywrt-wifi',
            self.etc / 'init.d/easywrt-wifi-schedule',
            self.sbin / 'easywrt-wifi-schedule',
            self.usr_share / 'luci/menu.d/easywrt-wifi.json',
            self.rpcd / 'acl.d/easywrt-wifi.json',
            self.rpcd / 'ucode/easywrt-wifi.uc',
            self.usr_share / 'ucode/cortex/wifischedule.uc',
            self.www / 'cortex/radio.js',
            self.www / 'cortex/repeater.js',
            self.www / 'cortex/repeaterui.js',
            self.www / 'cortex/wifiwan.js',
            self.www / 'cortex/wifiwanui.js',
            self.www / 'view/cortex/set/wifi.js',
        ]
        self.multiap_files = [
            self.etc / 'init.d/easywrt-aps',
            self.usr_libexec / 'easywrt-ap-poll',
            self.usr_libexec / 'easywrt-mesh-recover',
            self.usr_libexec / 'easywrt-ap-report.uc',
            self.usr_share / 'easywrt/ap-enroll.sh',
            self.usr_share / 'easywrt/ap-revoke.sh',
            self.usr_share / 'luci/menu.d/easywrt-multiap.json',
            self.rpcd / 'acl.d/easywrt-aps.json',
            self.rpcd / 'ucode/easywrt-aps.uc',
            self.www / 'cortex/accesspoints.js',
            self.www / 'view/cortex/set/accesspoints.js',
        ]
        self.traffic_files = [
            self.www / 'cortex/nlbw.js',
            self.etc / 'init.d/easywrt-nlbwmon-watchdog',
            self.usr_libexec / 'easywrt-nlbwmon-watchdog',
            self.usr_libexec / 'easywrt-traffic-persist',
            self.rpcd / 'acl.d/easywrt-traffic.json',
        ]
        self.latency_files = [
            self.config / 'cortex-latency',
            self.etc / 'init.d/cortex-latency',
            self.sbin / 'cortex-latency',
            self.rpcd / 'acl.d/cortex-latency.json',
            self.rpcd / 'ucode/cortex-latency.uc',
            self.usr_share / 'ucode/cortex/latency.uc',
            self.www / 'cortex/latency.js',
        ]
        self.clientid_files = [
            self.etc / 'init.d/cortex-clientid',
            self.sbin / 'cortex-clientid',
            self.rpcd / 'acl.d/cortex-clientid.json',
            self.rpcd / 'ucode/cortex-clientid.uc',
        ] + [self.usr_share / 'ucode/cortex/clientid' / name for name in (
            'classify.uc', 'dhcp.uc', 'dns.uc', 'fingerprint.uc', 'history.uc',
            'mdns.uc', 'oui.uc', 'override.uc', 'state.uc', 'wire.uc')]
        self.chanai_files = [
            self.config / 'cortex-chanai',
            self.etc / 'init.d/cortex-chanai',
            self.sbin / 'cortex-chanai',
            self.rpcd / 'acl.d/cortex-chanai.json',
            self.rpcd / 'ucode/cortex-chanai.uc',
            self.usr_share / 'ucode/cortex/chanai.uc',
            self.usr_share / 'ucode/cortex/chanai/engine.uc',
            self.usr_share / 'ucode/cortex/chanai/sys.uc',
            self.www / 'cortex/chanai.js',
            self.www / 'cortex/chanai.css',
            self.www / 'view/cortex/set/chanai.js',
            self.usr_share / 'luci/menu.d/easywrt-chanai.json',
        ]
        self.dns_activity_files = [
            self.etc / 'init.d/easywrt-activity',
            self.usr_libexec / 'easywrt-activity.uc',
            self.usr_libexec / 'easywrt-adguard.uc',
            self.usr_libexec / 'easywrt-dns-control',
            self.usr_share / 'easywrt/activity.json',
            self.usr_share / 'easywrt/activity-notices.txt',
            self.rpcd / 'acl.d/easywrt-activity.json',
            self.rpcd / 'ucode/easywrt-activity.uc',
            self.www / 'cortex/activity.js',
            self.www / 'view/cortex/set/activity.js',
            self.usr_share / 'luci/menu.d/easywrt-dns-activity.json',
        ]
        self.history_files = [
            self.www / 'cortex/history.js',
            self.rpcd / 'acl.d/easywrt-history.json',
        ]
        self.analytics_files = [
            self.rpcd / 'ucode/easywrt-analytics.uc',
            self.rpcd / 'acl.d/easywrt-analytics.json',
            self.usr_share / 'ucode/cortex/eventhistory.uc',
            self.usr_share / 'ucode/cortex/regional.uc',
            self.usr_share / 'ucode/cortex/geoip.uc',
            self.usr_share / 'ucode/cortex/analyticsstore.uc',
            self.usr_libexec / 'easywrt-analytics.uc',
            self.etc / 'init.d/easywrt-analytics',
            self.www / 'cortex/regions.js',
            self.www / 'cortex/regions.css',
            self.www / 'cortex/regionmap.js',
        ]
        self.cloud_files = [
            self.etc / 'init.d/easywrt-cloud',
            self.usr_libexec / 'easywrt-cloud.uc',
            self.usr_share / 'ucode/cortex/cloud.uc',
            self.usr_share / 'ucode/cortex/historystore.uc',
            self.usr_share / 'ucode/cortex/sync.uc',
            self.www / 'cortex/cloud.js',
            self.rpcd / 'ucode/easywrt-cloud.uc',
            self.rpcd / 'acl.d/easywrt-cloud.json',
        ]
        self.storage_files = [
            self.etc / 'hotplug.d/block/90-easywrt-storage',
            self.usr_libexec / 'easywrt-storage.uc',
            self.usr_libexec / 'easywrt-usb-prepare',
            self.rpcd / 'ucode/easywrt-storage.uc',
            self.rpcd / 'acl.d/easywrt-storage.json',
            self.usr_share / 'ucode/cortex/storage.uc',
            self.usr_share / 'ucode/cortex/usb.uc',
            self.usr_share / 'ucode/cortex/prepare.uc',
            self.www / 'cortex/storage.js',
            self.www / 'cortex/storage.css',
            self.www / 'view/cortex/set/storage.js',
            self.usr_share / 'luci/menu.d/easywrt-storage.json',
        ]
        self.sqm_files = [
            self.www / 'cortex/sqm.js',
            self.rpcd / 'acl.d/easywrt-sqm.json',
            self.rpcd / 'ucode/easywrt-sqm.uc',
            self.rpcd / 'acl.d/easywrt-autorate.json',
            self.rpcd / 'ucode/easywrt-autorate.uc',
            self.usr_share / 'ucode/cortex/sqm.uc',
            self.usr_share / 'ucode/cortex/sqm_autorate.uc',
            self.usr_share / 'ucode/cortex/sqm_job.uc',
            self.usr_share / 'ucode/cortex/autorate_scan.uc',
            self.etc / 'init.d/easywrt-cake-autorate',
            self.etc / 'hotplug.d/iface/99-easywrt-cake-autorate',
            self.usr_libexec / 'easywrt-cake-autorate',
            self.usr_libexec / 'easywrt-autorate-rpc',
            self.usr_lib / 'easywrt-cake-autorate/LICENCE.md',
            self.usr_lib / 'easywrt-cake-autorate/README.easywrt.md',
            self.usr_lib / 'easywrt-cake-autorate/cake-autorate.sh',
            self.usr_lib / 'easywrt-cake-autorate/defaults.sh',
            self.usr_lib / 'easywrt-cake-autorate/lib.sh',
        ]
        self.parental_files = [
            self.etc / 'init.d/easywrt-parental',
            self.usr_libexec / 'easywrt-parental',
            self.usr_share / 'ucode/cortex/parental.uc',
            self.usr_share / 'ucode/cortex/parental_adguard.uc',
            self.usr_share / 'ucode/cortex/parental_adguard.uc',
            self.rpcd / 'ucode/easywrt-parental.uc',
            self.rpcd / 'acl.d/easywrt-parental.json',
            self.usr_share / 'luci/menu.d/easywrt-parental.json',
            self.www / 'view/cortex/set/parental.js',
        ]
        self.vpn_files = [
            self.usr_share / 'luci/menu.d/easywrt-vpn.json',
            self.rpcd / 'acl.d/easywrt-vpn.json',
            self.www / 'cortex/wg.js',
            self.www / 'view/cortex/set/vpn.js',
        ]
        self.multiwan_files = [
            self.config / 'cortex-multiwan',
            self.etc / 'init.d/cortex-multiwan',
            self.sbin / 'cortex-multiwan',
            self.rpcd / 'acl.d/cortex-multiwan.json',
            self.rpcd / 'ucode/cortex-multiwan.uc',
            self.usr_share / 'ucode/cortex/multiwan.uc',
            self.www / 'cortex/multiwan.js',
        ]
        self.notify_files = [
            self.config / 'easywrt-notify',
            self.etc / 'init.d/easywrt-notify',
            self.sbin / 'easywrt-notify',
            self.rpcd / 'acl.d/easywrt-notify.json',
            self.rpcd / 'ucode/easywrt-notify.uc',
            self.usr_share / 'ucode/cortex/notify.uc',
            self.www / 'view/cortex/set/notify.js',
            self.usr_share / 'luci/menu.d/easywrt-notify.json',
        ]
        self.admins_files = [
            self.config / 'easywrt-admins',
            self.usr_share / 'luci/menu.d/easywrt-admins.json',
            self.rpcd / 'acl.d/easywrt-admins.json',
            self.rpcd / 'ucode/easywrt-admins.uc',
            self.usr_share / 'ucode/cortex/admins.uc',
            self.www / 'view/cortex/admins.js',
        ]
        self.addon_files = {
            'speedtest': self.integration_files,
            'adguard': self.adguard_files,
            'usteer': self.usteer_files,
            'wifi': self.wifi_files,
            'multiap': self.multiap_files,
            'traffic': self.traffic_files,
            'latency': self.latency_files,
            'clientid': self.clientid_files,
            'chanai': self.chanai_files,
            'dns-activity': self.dns_activity_files,
            'history': self.history_files,
            'analytics': self.analytics_files,
            'cloud': self.cloud_files,
            'storage': self.storage_files,
            'sqm': self.sqm_files,
            'parental': self.parental_files,
            'vpn': self.vpn_files,
            'multiwan': self.multiwan_files,
            'notify': self.notify_files,
            'admins': self.admins_files,
        }
        self._write_manager(self.apk, 'apk')
        self._write_manager(self.opkg, 'opkg')
        self._write_df(100000, 100000)
        for d in (self.feed_apk.parent, self.feed_opkg.parent):
            d.mkdir(parents=True, exist_ok=True)
        self.feed_apk.write_text('https://downloads.openwrt.org/releases/25.12.6/packages/x86_64/base\n')
        self.feed_opkg.write_text('src/gz base https://downloads.openwrt.org/releases/24.10.5/packages/x86_64/base\n')
        self.set_packages({'luci-theme-easywrt': '1.1.0-r19'})

    def _write_manager(self, path, kind):
        pkg_files = {ADDON_PACKAGES[k]: [str(p) for p in v] for k, v in self.addon_files.items()}
        body = f'''#!{sys.executable}
import json, re, sys, time
from pathlib import Path
KIND = {kind!r}
CALLS = Path({str(self.calls)!r})
MUTATED = Path({str(self.mutated)!r})
STATE = Path({str(self.state)!r})
CONTROL = Path({str(self.control)!r})
PKG_FILES = {pkg_files!r}

def load_state():
    try: return json.loads(STATE.read_text())
    except Exception: return {{}}
def save_state(s):
    STATE.write_text(json.dumps(s))
def control():
    try: return json.loads(CONTROL.read_text())
    except Exception: return {{}}
def log(args):
    with CALLS.open('a') as f: f.write(' '.join(args) + '\\n')
def mutate(args):
    with MUTATED.open('a') as f: f.write(' '.join(args) + '\\n')

args = sys.argv[1:]
log(args)
state = load_state()

if args[:1] == ['update']:
    sys.exit(0)

if KIND == 'apk' and args[:1] == ['info'] and len(args) >= 2 and args[1] == '-s':
    pkg = args[2] if len(args) > 2 else ''
    print((pkg + '-1 installed size:') if pkg else 'installed size:')
    print('512 KiB')
    sys.exit(0)

if KIND == 'apk' and args[:1] == ['info']:
    if len(args) < 3 or args[1] not in ('-e', '-v'):
        sys.exit(2)
    pkg = args[2]
    if pkg not in state:
        sys.exit(1)
    if args[1] == '-e':
        print(pkg)
    elif control().get('apk_verbose'):
        print('Name: ' + pkg)
        print('Version: ' + state[pkg])
        print('Description: verbose output from apk-tools 3')
    else:
        print(pkg + '-' + state[pkg])
    sys.exit(0)

if KIND == 'apk' and args[:2] == ['list', '-I'] and len(args) == 3:
    pkg = args[2]
    if pkg in state:
        print(pkg + '-' + state[pkg] + ' noarch {{' + pkg + '}} [installed]')
    sys.exit(0)

if KIND == 'opkg' and args[:1] == ['status'] and len(args) == 2:
    pkg = args[1]
    if pkg in state:
        print('Package: ' + pkg)
        print('Version: ' + state[pkg])
        print('Status: install user installed')
    else:
        print('Package: ' + pkg)
        print('Status: deinstall ok config-files')
    sys.exit(0)

if (KIND == 'apk' and args[:1] == ['--simulate']) or (KIND == 'opkg' and args[:1] == ['--noaction']):
    if control().get('simulate') == 'fail':
        sys.exit(1)
    print(control().get('simulate_output', ''))
    sys.exit(0)

if KIND == 'apk' and 'add' in args:
    action = 'install'
elif KIND == 'apk' and 'del' in args:
    action = 'remove'
elif KIND == 'opkg' and args[:2] == ['--force-reinstall', 'install']:
    action = 'repair'
elif KIND == 'opkg' and args[:1] == ['install']:
    action = 'install'
elif KIND == 'opkg' and args[:1] == ['remove']:
    action = 'remove'
else:
    mutate(args)
    sys.exit(2)

mutate(args)
block = control().get('mutation_block')
if block:
    Path(block['ready']).write_text('ready')
    deadline = time.time() + 10
    while not Path(block['go']).exists() and time.time() < deadline:
        time.sleep(0.02)
print(control().get('output', ''))
mode = control().get('mutation')
fail_pkg = control().get('fail_package')
if mode == 'fail':
    sys.exit(1)
skip = set(control().get('skip_files', []))
for name in control().get('delete_files', []):
    try: Path(name).unlink()
    except FileNotFoundError: pass

if action in ('install', 'repair'):
    if action == 'repair' and KIND == 'apk':
        pkg = args[-1]
        if pkg not in state:
            sys.exit(1)
        version = state[pkg]
    else:
        target = args[-1]
        m = re.search(r'(easywrt-(?:addon-[a-z0-9-]+|wifi|multiap))[-_]([0-9]+\\.[0-9]+\\.[0-9]+-r[0-9]+)', target)
        if not m:
            start = args.index('add') + 1 if KIND == 'apk' else args.index('install') + 1
            names = [a for a in args[start:] if not a.startswith('-')]
            if not names:
                sys.exit(2)
            for name in names:
                if fail_pkg == name:
                    sys.exit(1)
                if mode != 'noop':
                    state[name] = '1.0.0-r1'
            if mode != 'noop':
                save_state(state)
            sys.exit(0)
        pkg = m.group(1)
        version = m.group(2)
    if fail_pkg == pkg:
        sys.exit(1)
    if mode == 'wrong_version':
        version = '9.9.9-r9'
    if mode == 'noop':
        sys.exit(0)
    state[pkg] = version
    save_state(state)
    files = [Path(p) for p in PKG_FILES.get(pkg, [])]
    if mode == 'partial_files':
        files = files[:-1]
    for p in files:
        if str(p) in skip:
            continue
        p.parent.mkdir(parents=True, exist_ok=True)
        if p.exists() and '/config/' in str(p):
            continue
        p.write_text('// fixture\\n')
    sys.exit(0)

pkg = args[-1]
if mode == 'noop':
    sys.exit(0)
if pkg not in state:
    sys.exit(1)
del state[pkg]
save_state(state)
files = [Path(p) for p in PKG_FILES.get(pkg, [])]
if mode == 'leftover_file':
    files = files[1:]
for p in files:
    try: p.unlink()
    except FileNotFoundError: pass
sys.exit(0)
'''
        if type(self)._write_manager is not Fixture._write_manager:
            path.write_text(body)
            path.chmod(0o700)
            return
        (self.tmp / f'manager-{kind}.py').write_text(body)
        if path.is_symlink():
            return
        try:
            path.unlink()
        except FileNotFoundError:
            pass
        path.symlink_to(_SHARED_TOOL)

    def _write_df(self, storage, tmp, root=None):
        if root is None:
            root = tmp
        (self.tmp / 'df-config').write_text(f'{int(storage)} {int(tmp)} {int(root)}\n')
        if self.df.is_symlink():
            return
        try:
            self.df.unlink()
        except FileNotFoundError:
            pass
        self.df.symlink_to(_SHARED_TOOL)

    def df_tool(self, storage=100000, tmp=100000, root=None):
        self._write_df(storage, tmp, root)

    def set_packages(self, packages):
        self.state.write_text(json.dumps(packages))

    def hold_apk_lock(self):
        import fcntl
        fd = os.open(self.apk_lock, os.O_WRONLY | os.O_CREAT, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not hasattr(self, '_locks'):
            self._locks = []
        self._locks.append(fd)

    def hold_opkg_lock(self):
        import fcntl
        fd = os.open(self.opkg_lock, os.O_WRONLY | os.O_CREAT, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not hasattr(self, '_locks'):
            self._locks = []
        self._locks.append(fd)

    def hold_opkg_lockf(self):
        import fcntl
        fd = os.open(self.opkg_lock, os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not hasattr(self, '_locks'):
            self._locks = []
        self._locks.append(fd)

    def speedtest_live(self, pid=4242):
        self.speedtest_run.mkdir(parents=True, exist_ok=True)
        proc = self.proc / str(pid)
        proc.mkdir(parents=True, exist_ok=True)
        (proc / 'cmdline').write_bytes(b'/usr/sbin/cortex-speedtest\x00run\x00')
        self.speedtest_pid.write_text(str(pid))
        self.speedtest_status.write_text(json.dumps({'state': 'running', 'updated': int(time.time())}))

    def close(self):
        import fcntl
        for fd in getattr(self, '_locks', []):
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(fd)
            except OSError:
                pass
        self._locks = []

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass

    def packages(self):
        return json.loads(self.state.read_text())

    def build_catalog(self, version='1.1.0-r19', core='1.1.0-r19', arch='all',
                      depends=None, include_apk=True, include_ipk=True,
                      speedtest_bytes=None, recovery_bytes=None,
                      packages=('speedtest',), package_bytes=None):
        spd = speedtest_bytes if speedtest_bytes is not None else b'speedtest package payload ' + version.encode() + b' ' * 2048
        rec = recovery_bytes if recovery_bytes is not None else b'recovery package payload ' + core.encode() + b' ' * 2048
        if package_bytes is None:
            package_bytes = {}
        files = {}
        def add_format(kind, pkg, ver, data):
            name = f'{pkg}-{ver}.apk' if kind == 'apk' else f'{pkg}_{ver}_all.ipk'
            (self.addons_dir / name).write_bytes(data)
            files[(pkg, kind)] = {
                'file': name,
                'sha256': hashlib.sha256(data).hexdigest(),
                'size': len(data),
                'arch': arch,
            }
        entries = {}
        for addon_id in packages:
            pkg = ADDON_PACKAGES[addon_id]
            if addon_id == 'speedtest':
                data = spd
            elif addon_id in package_bytes:
                data = package_bytes[addon_id]
            else:
                data = (addon_id + ' package payload ' + version).encode() + b' ' * 2048
            entry = {
                'package': pkg,
                'version': version,
                'depends': list(depends) if depends is not None else list(ADDON_DEPENDS[addon_id]),
            }
            if include_apk:
                add_format('apk', pkg, version, data)
                entry['apk'] = files[(pkg, 'apk')]
            if include_ipk:
                add_format('ipk', pkg, version, data)
                entry['ipk'] = files[(pkg, 'ipk')]
            entries[addon_id] = entry
        recovery = {'package': 'luci-theme-easywrt'}
        if include_apk:
            add_format('apk', 'luci-theme-easywrt', core, rec)
            recovery['apk'] = files[('luci-theme-easywrt', 'apk')]
        if include_ipk:
            add_format('ipk', 'luci-theme-easywrt', core, rec)
            recovery['ipk'] = files[('luci-theme-easywrt', 'ipk')]
        return {
            'schema': 1,
            'core': core,
            'packages': entries,
            'recovery': recovery,
        }

    def write_catalog(self, doc, key='public-key', sign=True, sig=None):
        meta = json.dumps(doc, separators=(',', ':')).encode()
        self.catalog.write_bytes(meta)
        self.pubkey.write_bytes(key.encode())
        if sig is not None:
            self.catalog_sig.write_text(sig)
        elif sign:
            token = 'sig:' + hashlib.sha256(key.encode() + meta).hexdigest()
            self.catalog_sig.write_text(token)
        elif self.catalog_sig.exists():
            self.catalog_sig.unlink()

    def install_integration(self, addon_id='speedtest'):
        for p in self.addon_files[addon_id]:
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text('// fixture\n')

    def install_addon(self, addon_id, version='1.1.0-r19'):
        packages = self.packages()
        packages[ADDON_PACKAGES[addon_id]] = version
        self.set_packages(packages)
        self.install_integration(addon_id)

    def install_speedtest(self, version='1.1.0-r19'):
        self.install_addon('speedtest', version)

    def install_adguard(self, version='1.1.0-r19'):
        self.install_addon('adguard', version)

    def install_usteer(self, version='1.1.0-r19'):
        self.install_addon('usteer', version)

    def source(self, driver=None):
        src = (SHARE / 'rpcd/ucode/easywrt-addons.uc').read_text()
        q = lambda p: "'" + str(p) + "'"
        replacements = [
            ("'/etc/easywrt/addons-catalog.json.sig'", q(self.catalog_sig)),
            ("'/etc/easywrt/addons-catalog.json'", q(self.catalog)),
            ("'/etc/easywrt/addons.pub'", q(self.pubkey)),
            ("'/etc/easywrt/addons'", q(self.addons_dir)),
            ("'/var/lock/opkg.lock'", q(self.opkg_lock)),
            ("'/lib/apk/db/lock'", q(self.apk_lock)),
            ("'/lib/apk/db/installed'", q(self.apk_db)),
            ("'/usr/lib/opkg/status'", q(self.opkg_db)),
            ("'/etc/apk/repositories'", q(self.feed_apk)),
            ("'/etc/apk/repositories.d'", q(self.feed_apk_dir)),
            ("'/etc/opkg/distfeeds.conf'", q(self.feed_opkg)),
            ("'/usr/libexec/package-manager-call'", q(self.pmc)),
            ("'/var/lock'", q(self.lock_parent)),
            ("'/tmp/easywrt-update/job.json'", q(self.update_job)),
            ("'/tmp/easywrt-addons-jobs'", q(self.jobs_dir)),
            ("'/usr/libexec/easywrt-addons-job'", q(self.job_helper)),
            ("'/usr/bin/ubus'", q(self.missing)),
            ("'/bin/ubus'", q(self.missing)),
            ("'/sbin/ubus'", q(self.missing)),
            ("'/etc/board.json'", q(self.board_json)),
            ("'/proc/locks'", q(self.proc_locks)),
            ("const SPEEDTEST_PROC = '/proc';", "const SPEEDTEST_PROC = " + q(self.proc) + ";"),
            ("'/tmp/cortex-speedtest'", q(self.speedtest_run)),
            ("'/etc/easywrt/offline'", q(self.offline)),
            ("'/etc/config/cortex-speedtest'", q(self.etc / 'config/cortex-speedtest')),
            ("'/etc/init.d/cortex-speedtest'", q(self.etc / 'init.d/cortex-speedtest')),
            ("'/usr/sbin/cortex-speedtest'", q(self.sbin / 'cortex-speedtest')),
            ("'/usr/share/ucode/cortex/speedtest.uc'", q(self.usr_share / 'ucode/cortex/speedtest.uc')),
            ("'/etc/config'", q(self.config)),
            ("'/www/luci-static/resources'", q(self.www)),
            ("'/usr/share/rpcd'", q(self.rpcd)),
            ("'/usr/bin/apk'", q(self.apk)),
            ("'/bin/apk'", q(self.missing)),
            ("'/bin/opkg'", q(self.opkg)),
            ("'/usr/bin/opkg'", q(self.missing)),
            ("'/bin/df'", q(self.df)),
            ("'/usr/bin/df'", q(self.missing)),
            ("'/usr/bin/usign'", q(self.usign)),
            ("'/bin/usign'", q(self.missing)),
            ("'/sbin/usign'", q(self.missing)),
            ("'/overlay'", q(self.overlay)),
            ("'/tmp'", q(self.tmpdir)),
            ("'/etc/adguardhome/adguardhome.yaml'", q(self.adguard_config)),
            ("'/etc/init.d/adguardhome'", q(self.adguard_init)),
            ("'/usr/bin/AdGuardHome'", q(self.adguard_bin)),
            ("'/etc/config/usteer'", q(self.usteer_config)),
            ("'/etc/init.d/usteer'", q(self.usteer_init)),
            ("'/usr/sbin/usteer'", q(self.usteer_bin)),
            ("'/etc/easywrt/service-ownership.json'", q(self.ownership_state)),
            ("'/etc/easywrt/transactions'", q(self.transactions)),
            ("'/etc/config/dawn'", q(self.dawn_config)),
            ("'/etc/easywrt-protection/access.json'", q(self.adguard_access)),
            ("'/etc/easywrt-protection/.account-lock'", q(self.adguard_lock)),
            ("'/usr/libexec/easywrt-adguard-account'", q(self.usr_libexec / 'easywrt-adguard-account')),
            ("'/usr/share/luci/menu.d/easywrt-adguard.json'", q(self.usr_share / 'luci/menu.d/easywrt-adguard.json')),
            ("'/usr/share/luci/menu.d/easywrt-usteer.json'", q(self.usr_share / 'luci/menu.d/easywrt-usteer.json')),
            ("'/usr/share/ucode/cortex/blocking.uc'", q(self.usr_share / 'ucode/cortex/blocking.uc')),
            ("'/etc/init.d/easywrt-aps'", q(self.etc / 'init.d/easywrt-aps')),
            ("'/usr/libexec/easywrt-ap-poll'", q(self.usr_libexec / 'easywrt-ap-poll')),
            ("'/usr/libexec/easywrt-ap-report.uc'", q(self.usr_libexec / 'easywrt-ap-report.uc')),
            ("'/usr/share/easywrt/ap-enroll.sh'", q(self.usr_share / 'easywrt/ap-enroll.sh')),
            ("'/usr/share/easywrt/ap-revoke.sh'", q(self.usr_share / 'easywrt/ap-revoke.sh')),
            ("'/usr/share/luci/menu.d/easywrt-multiap.json'", q(self.usr_share / 'luci/menu.d/easywrt-multiap.json')),
            ("'/usr/share/luci/menu.d/easywrt-wifi.json'", q(self.usr_share / 'luci/menu.d/easywrt-wifi.json')),
            ("'/etc/config/", "'" + str(self.config) + '/'),
            ("'/etc/hotplug.d/iface/", "'" + str(self.etc / 'hotplug.d/iface') + '/'),
            ("'/etc/init.d/", "'" + str(self.etc / 'init.d') + '/'),
            ("'/usr/sbin/", "'" + str(self.sbin) + '/'),
            ("'/usr/libexec/", "'" + str(self.usr_libexec) + '/'),
            ("'/usr/lib/", "'" + str(self.usr_lib) + '/'),
            ("'/usr/share/ucode/", "'" + str(self.usr_share / 'ucode') + '/'),
            ("'/usr/share/easywrt/", "'" + str(self.usr_share / 'easywrt') + '/'),
            ("'/usr/share/luci/", "'" + str(self.usr_share / 'luci') + '/'),
        ]
        for old, new in replacements:
            src = src.replace(old, new)
        src = src.replace("import { cursor } from 'uci';", FAKE_UCI)
        src = src.replace("return { 'easywrt.addons': methods };",
                          driver if driver is not None else
                          "print(sprintf('%J', methods[ARGV[0]].call({args: json(ARGV[1])})));")
        return src

    def write_script(self, exe):
        script = self.tmp / 'addons.uc'
        script.write_text(self.source())
        self.job_helper.write_text(
            '#!/bin/sh\n'
            f'exec {shlex.quote(str(exe))} -L {shlex.quote(str(exe.parent / "*.so"))} '
            f'{shlex.quote(str(script))} __run_job "$1" </dev/null >/dev/null 2>&1\n')
        self.job_helper.chmod(0o700)

    def invoke(self, exe, method, args, timeout=30):
        script = self.tmp / 'addons.uc'
        cmd = [str(exe), '-L', str(exe.parent / '*.so'), str(script), method, json.dumps(args)]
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

    def run(self, exe, method, *, timeout=30, wait=True, **args):
        self.write_script(exe)
        result = self.invoke(exe, method, args, timeout=timeout)
        if wait and method in ('apply', 'mode_apply') and result.get('accepted') is True:
            job_id = result['job']['id']
            deadline = time.monotonic() + timeout
            while True:
                status = self.invoke(exe, 'job_status', {'id': job_id}, timeout=5)
                if status.get('done'):
                    return status
                if time.monotonic() >= deadline:
                    raise AssertionError(f'addons {method} job {job_id} did not finish in {timeout}s: {status}')
                time.sleep(0.02)
        return result
    def mutation_calls(self):
        if not self.mutated.exists():
            return []
        return self.mutated.read_text().splitlines()


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class AddonsOpsTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.fx = Fixture(self.tmp)
        self.exe = BINS[-1]

    def tearDown(self):
        self.fx.close()
        for p in [self.fx.config, self.fx.lock_parent, self.fx.addons_dir]:
            try:
                p.chmod(0o755)
            except OSError:
                pass
        self.folder.cleanup()

    def ready(self, packages=None, **catalog):
        if packages is not None:
            self.fx.set_packages(packages)
        self.fx.df_tool()
        doc = self.fx.build_catalog(**catalog)
        self.fx.write_catalog(doc)
        return doc

    def assert_no_mutation(self):
        self.assertEqual(self.fx.mutation_calls(), [])
        self.assertFalse(self.fx.lock_dir.exists())

    def test_persistent_apk_lock_file_is_not_busy_and_verbose_apk_info_falls_back(self):
        self.ready()
        self.fx.apk_lock.write_text('')
        self.fx.control.write_text(json.dumps({'apk_verbose': True}))
        inv = self.fx.run(self.exe, 'inventory')
        self.assertTrue(inv['capabilities']['install'])
        pkg = {p['id']: p for p in inv['packages']}['speedtest']
        self.assertFalse(pkg['installed'])
        self.assertTrue(pkg['available'])
        review = self.fx.run(self.exe, 'review', ids=['speedtest'])
        self.assertTrue(review['ok'], review['blockers'])
        applied = self.fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertTrue(applied['ok'], applied)
        inv = self.fx.run(self.exe, 'inventory')
        pkg = {p['id']: p for p in inv['packages']}['speedtest']
        self.assertTrue(pkg['installed'])
        self.assertEqual(pkg['version'], '1.1.0-r19')
        self.assertTrue(pkg['can_remove'])
        verbose = subprocess.run(
            [str(self.fx.apk), 'info', '-v', 'easywrt-addon-speedtest'],
            capture_output=True, text=True)
        self.assertEqual(verbose.returncode, 0, verbose.stderr)
        self.assertIn('Name: easywrt-addon-speedtest', verbose.stdout)
        self.assertIn('Version: 1.1.0-r19', verbose.stdout)

    def test_speedtest_preserved_config_alone_is_not_installed_or_broken(self):
        self.ready()
        self.fx.install_speedtest()
        packages = self.fx.packages()
        del packages['easywrt-addon-speedtest']
        self.fx.set_packages(packages)
        keep = self.fx.etc / 'config/cortex-speedtest'
        for path in self.fx.integration_files:
            if path != keep:
                path.unlink()
        inv = self.fx.run(self.exe, 'inventory')
        pkg = {p['id']: p for p in inv['packages']}['speedtest']
        self.assertFalse(pkg['installed'])
        self.assertNotEqual(pkg['state'], 'broken')
        self.assertFalse(pkg['can_remove'])

    def test_inventory_blocks_removing_an_addon_another_installed_addon_needs(self):
        self.fx.set_packages({'luci-theme-easywrt': '1.1.0-r19'})
        self.fx.df_tool()
        self.fx.write_catalog(self.fx.build_catalog(packages=('storage', 'cloud')))
        self.fx.install_addon('storage')
        inv = {p['id']: p for p in self.fx.run(self.exe, 'inventory')['packages']}
        self.assertTrue(inv['storage']['can_remove'])
        self.fx.install_addon('cloud')
        inv = {p['id']: p for p in self.fx.run(self.exe, 'inventory')['packages']}
        self.assertFalse(inv['storage']['can_remove'])
        self.assertEqual(inv['storage']['remove_blocker'], 'Cloud History depends on Log Storage.')
        self.assertTrue(inv['cloud']['can_remove'])
        review = self.fx.run(self.exe, 'review', ids=['storage'], operation='remove')
        self.assertIn('Cloud History depends on Log Storage.', review['blockers'])
        self.assert_no_mutation()
        # Log Storage removed outside EasyWRT: Cloud History says it cannot work.
        packages = self.fx.packages()
        del packages['easywrt-addon-storage']
        self.fx.set_packages(packages)
        for path in self.fx.addon_files['storage']:
            path.unlink()
        inv = {p['id']: p for p in self.fx.run(self.exe, 'inventory')['packages']}
        self.assertEqual(inv['cloud']['action'], 'unavailable')
        self.assertEqual(inv['cloud']['reason'], 'Needs Log Storage. Install it again in Settings > Add-ons.')
        self.assertTrue(inv['cloud']['can_remove'])

    def test_signed_catalog_install_remove_happy_path_apk(self):
        self.ready()
        inv = self.fx.run(self.exe, 'inventory')
        self.assertTrue(inv['capabilities']['install'])
        self.assertIsNone(inv['capabilities']['reason'])
        pkg = {p['id']: p for p in inv['packages']}['speedtest']
        self.assertFalse(pkg['installed'])
        self.assertTrue(pkg['available'])
        self.assertEqual(pkg['state'], 'available')
        self.assertEqual(pkg['action'], 'install')
        self.assertFalse(pkg['can_remove'])

        review = self.fx.run(self.exe, 'review', ids=['speedtest'])
        self.assertTrue(review['ok'])
        self.assertTrue(review['can_apply'])
        self.assertEqual(review['operation'], 'install')
        self.assertEqual(review['ids'], ['speedtest'])
        self.assertEqual(review['blockers'], [])
        self.assertEqual(review['items'][0]['action'], 'install')
        self.assert_no_mutation()
        self.assertEqual(self.fx.packages(), {'luci-theme-easywrt': '1.1.0-r19'})
        self.assertFalse(self.fx.integration_files[0].exists())

        applied = self.fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertTrue(applied['ok'], applied)
        self.assertEqual(applied['operation'], 'install')
        self.assertEqual(applied['ids'], ['speedtest'])
        self.assertTrue(applied['applied'])
        self.assertEqual(self.fx.packages()['easywrt-addon-speedtest'], '1.1.0-r19')
        for p in self.fx.integration_files:
            self.assertTrue(p.exists())
        self.assertFalse(self.fx.lock_dir.exists())
        install_calls = self.fx.mutation_calls()
        self.assertEqual(len(install_calls), 1)
        self.assertIn('add', install_calls[0])
        self.assertIn('easywrt-addon-speedtest-1.1.0-r19.apk', install_calls[0])

        inv = self.fx.run(self.exe, 'inventory')
        pkg = {p['id']: p for p in inv['packages']}['speedtest']
        self.assertTrue(pkg['installed'])
        self.assertFalse(pkg['available'])
        self.assertTrue(pkg['can_remove'])

        review = self.fx.run(self.exe, 'review', ids=['speedtest'], operation='remove')
        self.assertTrue(review['ok'])
        self.assertTrue(review['can_apply'])
        self.assertEqual(review['operation'], 'remove')
        self.assertEqual(review['items'][0]['action'], 'remove')

        removed = self.fx.run(self.exe, 'apply', ids=['speedtest'], operation='remove', confirm=True)
        self.assertTrue(removed['ok'], removed)
        self.assertEqual(removed['operation'], 'remove')
        self.assertEqual(removed['ids'], ['speedtest'])
        self.assertTrue(removed['applied'])
        self.assertNotIn('easywrt-addon-speedtest', self.fx.packages())
        for p in self.fx.integration_files:
            self.assertFalse(p.exists())
        self.assertFalse(self.fx.lock_dir.exists())
        remove_calls = self.fx.mutation_calls()
        self.assertEqual(len(remove_calls), 2)
        self.assertTrue(remove_calls[1].endswith('del easywrt-addon-speedtest'))

    def test_signed_catalog_install_remove_happy_path_opkg(self):
        self.fx.apk.unlink()
        self.ready()
        inv = self.fx.run(self.exe, 'inventory')
        self.assertEqual(inv['capabilities']['manager'], 'opkg')
        self.assertTrue(inv['capabilities']['install'])
        review = self.fx.run(self.exe, 'review', ids=['speedtest'])
        self.assertTrue(review['ok'])
        self.assertTrue(review['can_apply'])
        applied = self.fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertTrue(applied['ok'])
        self.assertEqual(self.fx.packages()['easywrt-addon-speedtest'], '1.1.0-r19')
        self.assertIn('easywrt-addon-speedtest_1.1.0-r19_all.ipk', self.fx.mutation_calls()[0])
        review = self.fx.run(self.exe, 'review', ids=['speedtest'], operation='remove')
        self.assertTrue(review['can_apply'])
        removed = self.fx.run(self.exe, 'apply', ids=['speedtest'], operation='remove', confirm=True)
        self.assertTrue(removed['ok'])
        self.assertNotIn('easywrt-addon-speedtest', self.fx.packages())
        self.assertTrue(self.fx.mutation_calls()[1].endswith('remove easywrt-addon-speedtest'))

    def test_verification_metadata_and_package_gates_never_mutate(self):
        def check_blocked(fx, exe, expected):
            review = fx.run(exe, 'review', ids=['speedtest'])
            self.assertFalse(review['ok'])
            self.assertFalse(review['can_apply'])
            self.assertTrue(any(expected in b for b in review['blockers']), review['blockers'])
            applied = fx.run(exe, 'apply', ids=['speedtest'], confirm=True)
            self.assertFalse(applied['ok'])
            self.assertEqual(fx.mutation_calls(), [])
            self.assertFalse(fx.lock_dir.exists())
            self.assertNotIn('easywrt-addon-speedtest', fx.packages())

        with self.subTest('missing catalog and key'):
            with tempfile.TemporaryDirectory() as folder:
                fx = Fixture(Path(folder))
                applied = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
                self.assertFalse(applied['ok'])
                self.assertEqual(applied['error'], 'install_unavailable')
                self.assertEqual(fx.mutation_calls(), [])
                review = fx.run(self.exe, 'review', ids=['speedtest'])
                self.assertFalse(review['can_apply'])
                self.assertTrue(any('metadata' in b for b in review['blockers']))

        with self.subTest('invalid metadata'):
            with tempfile.TemporaryDirectory() as folder:
                fx = Fixture(Path(folder))
                doc = fx.build_catalog()
                doc['schema'] = 2
                fx.write_catalog(doc)
                check_blocked(fx, self.exe, 'catalog is invalid')

        with self.subTest('bad signature'):
            with tempfile.TemporaryDirectory() as folder:
                fx = Fixture(Path(folder))
                fx.write_catalog(fx.build_catalog(), sig='bad-signature')
                check_blocked(fx, self.exe, 'signature is not valid')

        with self.subTest('missing signature'):
            with tempfile.TemporaryDirectory() as folder:
                fx = Fixture(Path(folder))
                fx.write_catalog(fx.build_catalog(), sign=False)
                check_blocked(fx, self.exe, 'signature is missing')

        with self.subTest('wrong trusted key'):
            with tempfile.TemporaryDirectory() as folder:
                fx = Fixture(Path(folder))
                fx.write_catalog(fx.build_catalog(), key='key-a')
                fx.pubkey.write_text('key-b')
                check_blocked(fx, self.exe, 'signature is not valid')

        with self.subTest('digest mismatch'):
            with tempfile.TemporaryDirectory() as folder:
                fx = Fixture(Path(folder))
                fx.write_catalog(fx.build_catalog())
                artifact = fx.addons_dir / 'easywrt-addon-speedtest-1.1.0-r19.apk'
                data = bytearray(artifact.read_bytes())
                data[-1] ^= 1
                artifact.write_bytes(bytes(data))
                check_blocked(fx, self.exe, 'does not match the signed catalog')

        with self.subTest('package file mismatch'):
            with tempfile.TemporaryDirectory() as folder:
                fx = Fixture(Path(folder))
                fx.write_catalog(fx.build_catalog())
                (fx.addons_dir / 'easywrt-addon-speedtest-1.1.0-r19.apk').unlink()
                check_blocked(fx, self.exe, 'package file is unavailable')

        with self.subTest('catalog file name mismatch'):
            with tempfile.TemporaryDirectory() as folder:
                fx = Fixture(Path(folder))
                doc = fx.build_catalog()
                doc['packages']['speedtest']['apk']['file'] = '../evil.apk'
                fx.write_catalog(doc)
                check_blocked(fx, self.exe, 'catalog is invalid')

    def test_compatibility_preconditions_and_locks_block_without_mutation(self):
        def blocked_case(mutate_doc=None, setup=None, after=None, expected='',
                         operation='install', lock_preexisting=False):
            with tempfile.TemporaryDirectory() as folder:
                fx = Fixture(Path(folder))
                if setup:
                    setup(fx)
                doc = fx.build_catalog()
                if mutate_doc:
                    mutate_doc(doc)
                fx.write_catalog(doc)
                if after:
                    after(fx)
                review = fx.run(self.exe, 'review', ids=['speedtest'], operation=operation)
                self.assertFalse(review['ok'])
                self.assertFalse(review['can_apply'])
                self.assertTrue(any(expected in b for b in review['blockers']),
                                (expected, review['blockers']))
                args = {'ids': ['speedtest'], 'confirm': True}
                if operation != 'install':
                    args['operation'] = operation
                applied = fx.run(self.exe, 'apply', **args)
                self.assertFalse(applied['ok'])
                self.assertEqual(fx.mutation_calls(), [])
                if lock_preexisting:
                    self.assertTrue(fx.lock_dir.exists())
                else:
                    self.assertFalse(fx.lock_dir.exists())
                if operation == 'remove':
                    self.assertIn('easywrt-addon-speedtest', fx.packages())
                    for p in fx.integration_files:
                        self.assertTrue(p.exists())
                else:
                    self.assertNotIn('easywrt-addon-speedtest', fx.packages())

        with self.subTest('core version mismatch'):
            def setup(fx):
                fx.set_packages({'luci-theme-easywrt': '1.1.0-r18'})
            blocked_case(setup=setup, expected='requires EasyWRT core 1.1.0-r19')

        with self.subTest('core missing'):
            blocked_case(setup=lambda fx: fx.set_packages({}), expected='EasyWRT core')

        with self.subTest('incompatible format'):
            def setup(fx):
                fx.apk.unlink()
            def mutate(doc):
                del doc['packages']['speedtest']['ipk']
                del doc['recovery']['ipk']
            blocked_case(mutate_doc=mutate, setup=setup, expected='compatible package format')

        with self.subTest('incompatible arch'):
            def mutate(doc):
                doc['packages']['speedtest']['apk']['arch'] = 'x86_64'
                doc['packages']['speedtest']['ipk']['arch'] = 'x86_64'
            blocked_case(mutate_doc=mutate, expected='architecture is not compatible')

        with self.subTest('missing dependency'):
            def mutate(doc):
                doc['packages']['speedtest']['depends'] = ['luci-theme-easywrt', 'curl']
            blocked_case(mutate_doc=mutate, expected='Missing dependency: curl')

        with self.subTest('insufficient overlay space'):
            blocked_case(setup=lambda fx: fx.df_tool(storage=0, tmp=100000),
                         expected='Not enough free space on /overlay')

        with self.subTest('insufficient tmp space'):
            blocked_case(setup=lambda fx: fx.df_tool(storage=100000, tmp=0),
                         expected='Not enough free space on /tmp')

        with self.subTest('native package lock'):
            blocked_case(setup=lambda fx: fx.hold_opkg_lock(),
                         expected='package manager is busy')

        with self.subTest('apk package lock'):
            blocked_case(setup=lambda fx: fx.hold_apk_lock(),
                         expected='package manager is busy')
            with tempfile.TemporaryDirectory() as folder:
                fx = Fixture(Path(folder))
                fx.hold_apk_lock()
                fx.write_catalog(fx.build_catalog())
                blockers = ' '.join(fx.run(self.exe, 'review', ids=['speedtest'], operation='install')['blockers'])
                self.assertNotIn('core', blockers)
                self.assertNotIn('Missing dependency', blockers)

        with self.subTest('update job conflict'):
            def setup(fx):
                fx.update_job.write_text(json.dumps({'id': 'u1', 'done': False}))
            blocked_case(setup=setup, expected='update is in progress')

        with self.subTest('in-progress addon lock'):
            blocked_case(setup=lambda fx: fx.lock_dir.mkdir(),
                         expected='add-on operation is in progress', lock_preexisting=True)

        with self.subTest('recovery missing'):
            def after(fx):
                (fx.addons_dir / 'luci-theme-easywrt-1.1.0-r19.apk').unlink()
            blocked_case(after=after, expected='recovery package is unavailable')

        with self.subTest('permission denied'):
            def setup(fx):
                fx.config.chmod(0o555)
            blocked_case(setup=setup, expected='not writable')

        with self.subTest('offline'):
            blocked_case(setup=lambda fx: fx.offline.write_text('offline\n'), expected='offline')

        with self.subTest('unsafe removal active test'):
            def setup(fx):
                fx.install_speedtest()
                fx.speedtest_live()
            blocked_case(setup=setup, expected='speed test is running', operation='remove')

        with self.subTest('unsafe removal busy lock'):
            def setup(fx):
                fx.install_speedtest()
                fx.hold_opkg_lock()
            blocked_case(setup=setup, expected='package manager is busy', operation='remove')

        with self.subTest('unsafe removal unsupported ID'):
            with tempfile.TemporaryDirectory() as folder:
                fx = Fixture(Path(folder))
                fx.set_packages({'luci-theme-easywrt': '1.1.0-r19', 'easywrt-multiap': '1.1.0-r19'})
                fx.install_integration()
                fx.write_catalog(fx.build_catalog())
                review = fx.run(self.exe, 'review', ids=['multiap'], operation='remove')
                self.assertFalse(review['ok'])
                self.assertFalse(review['can_apply'])
                self.assertTrue(any('Only Speed Test, AdGuard Home and uSteer can be removed' in b for b in review['blockers']))
                applied = fx.run(self.exe, 'apply', ids=['multiap'], operation='remove', confirm=True)
                self.assertFalse(applied['ok'])
                self.assertEqual(fx.mutation_calls(), [])

        with self.subTest('remove not installed'):
            with tempfile.TemporaryDirectory() as folder:
                fx = Fixture(Path(folder))
                fx.write_catalog(fx.build_catalog())
                review = fx.run(self.exe, 'review', ids=['speedtest'], operation='remove')
                self.assertFalse(review['ok'])
                self.assertTrue(any('not installed' in b for b in review['blockers']))
                applied = fx.run(self.exe, 'apply', ids=['speedtest'], operation='remove', confirm=True)
                self.assertFalse(applied['ok'])
                self.assertEqual(fx.mutation_calls(), [])

    def test_confirmation_ids_operations_and_unauthorized_calls_do_not_mutate(self):
        self.ready()
        for args in [
            {'ids': ['speedtest']},
            {'ids': ['speedtest'], 'confirm': False},
            {'ids': ['speedtest'], 'confirm': 'true'},
        ]:
            with self.subTest(args=args):
                res = self.fx.run(self.exe, 'apply', **args)
                self.assertFalse(res['ok'])
                self.assertEqual(res['error'], 'confirmation_required')
                self.assertIn('Confirm', res['reason'])
        self.assert_no_mutation()

        invalid = [
            ({'ids': ['speedtest'], 'operation': 'upgrade', 'confirm': True}, 'invalid_operation'),
            ({'ids': ['speedtest'], 'operation': 1, 'confirm': True}, 'invalid_operation'),
            ({'ids': ['bogus'], 'confirm': True}, 'invalid_id'),
            ({'ids': [None], 'confirm': True}, 'invalid_id'),
            ({'ids': 'speedtest', 'confirm': True}, 'invalid_ids'),
            ({'ids': ['speedtest', 'adguard'], 'confirm': True}, 'unsupported'),
            ({'ids': [], 'confirm': True}, 'unsupported'),
            ({'ids': ['speedtest; rm -rf /'], 'confirm': True}, 'invalid_id'),
        ]
        for args, error in invalid:
            with self.subTest(args=args):
                res = self.fx.run(self.exe, 'apply', **args)
                self.assertFalse(res['ok'])
                self.assertEqual(res['error'], error)
        self.assert_no_mutation()

        review = self.fx.run(self.exe, 'review', ids=['speedtest'], operation='upgrade')
        self.assertFalse(review['ok'])
        self.assertFalse(review['can_apply'])
        self.assertIn('Unsupported', review['blockers'][0])

        review = self.fx.run(self.exe, 'review', ids=['adguard'])
        self.assertFalse(review['ok'])
        self.assertFalse(review['can_apply'])
        self.assertTrue(any('not available in the signed pilot catalog' in b for b in review['blockers']))

    def test_package_manager_and_postcondition_failures_are_reported(self):
        self.ready()
        self.fx.control.write_text(json.dumps({'mutation': 'fail'}))
        failed = self.fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertFalse(failed['ok'])
        self.assertEqual(failed['error'], 'package_manager_failed')
        self.assertNotIn('easywrt-addon-speedtest', self.fx.packages())
        self.assertFalse(self.fx.lock_dir.exists())
        self.assertEqual(len(self.fx.mutation_calls()), 1)

        self.fx.mutated.unlink()
        self.fx.control.write_text(json.dumps({'mutation': 'noop'}))
        post = self.fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertFalse(post['ok'])
        self.assertEqual(post['error'], 'postcondition_failed')
        self.assertNotIn('easywrt-addon-speedtest', self.fx.packages())
        self.assertFalse(self.fx.lock_dir.exists())
        self.assertEqual(len(self.fx.mutation_calls()), 1)

        self.fx.mutated.unlink()
        self.fx.install_speedtest()
        self.fx.control.write_text(json.dumps({'mutation': 'fail'}))
        failed = self.fx.run(self.exe, 'apply', ids=['speedtest'], operation='remove', confirm=True)
        self.assertFalse(failed['ok'])
        self.assertEqual(failed['error'], 'package_manager_failed')
        self.assertIn('easywrt-addon-speedtest', self.fx.packages())
        for p in self.fx.integration_files:
            self.assertTrue(p.exists())
        self.assertFalse(self.fx.lock_dir.exists())
        self.assertEqual(len(self.fx.mutation_calls()), 1)

        self.fx.mutated.unlink()
        self.fx.control.write_text(json.dumps({'mutation': 'noop'}))
        post = self.fx.run(self.exe, 'apply', ids=['speedtest'], operation='remove', confirm=True)
        self.assertFalse(post['ok'])
        self.assertEqual(post['error'], 'postcondition_failed')
        self.assertIn('easywrt-addon-speedtest', self.fx.packages())
        for p in self.fx.integration_files:
            self.assertTrue(p.exists())
        self.assertFalse(self.fx.lock_dir.exists())
        self.assertEqual(len(self.fx.mutation_calls()), 1)

        self.fx.mutated.unlink()
        self.fx.control.write_text(json.dumps({'mutation': 'wrong_version'}))
        wrong = self.fx.run(self.exe, 'apply', ids=['speedtest'], operation='remove', confirm=True)
        # wrong_version only affects install; removal succeeds normally.
        self.assertTrue(wrong['ok'])

    def test_review_is_read_only_across_all_states(self):
        self.ready()
        before_state = self.fx.state.read_bytes()
        self.fx.run(self.exe, 'review', ids=['speedtest'])
        self.fx.run(self.exe, 'review', ids=['speedtest'], operation='remove')
        self.fx.run(self.exe, 'review', ids=['speedtest', 'adguard'])
        self.assertEqual(self.fx.state.read_bytes(), before_state)
        calls = self.fx.calls.read_text().splitlines()
        self.assertTrue(calls)
        self.assertTrue(all(c.startswith(('info ', 'list -I ', 'status ', '-Pk ')) for c in calls), calls)
        self.assert_no_mutation()


    def new_fixture(self, packages=None, catalog_ids=('speedtest', 'adguard', 'usteer'),
                    manager='apk', catalog=True, **catalog_kw):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        fx = Fixture(Path(folder.name))
        self.addCleanup(fx.close)
        if manager == 'opkg':
            fx.apk.unlink()
        if packages is not None:
            fx.set_packages(packages)
        fx.df_tool()
        if catalog:
            doc = fx.build_catalog(packages=catalog_ids, **catalog_kw)
            fx.write_catalog(doc)
        return fx

    def base_packages(self, addon=None):
        pkgs = {
            'luci-theme-easywrt': '1.1.0-r19',
            'ucode-mod-uloop': '1.0.0-r1', 'ucode-mod-socket': '1.0.0-r1',
            'ucode-mod-rtnl': '1.0.0-r1', 'ucode-mod-digest': '1.0.0-r1',
            'ucode-mod-nl80211': '1.0.0-r1', 'nlbwmon': '1.0.0-r1',
            'luci-app-nlbwmon': '1.0.0-r1', 'sqm-scripts': '1.0.0-r1',
            'luci-app-statistics': '1.0.0-r1', 'rrdtool1': '1.0.0-r1',
            'collectd-mod-interface': '1.0.0-r1', 'collectd-mod-rrdtool': '1.0.0-r1',
            'curl': '1.0.0-r1', 'firewall4': '1.0.0-r1', 'nftables': '1.0.0-r1',
            'luci-proto-wireguard': '1.0.0-r1', 'wireguard-tools': '1.0.0-r1',
            'luci-lib-uqr': '1.0.0-r1', 'python3-light': '1.0.0-r1',
            'python3-bcrypt': '1.0.0-r1', 'coreutils-stat': '1.0.0-r1'
        }
        if addon == 'usteer':
            pkgs['easywrt-wifi'] = '1.1.0-r19'
        return pkgs

    def assert_fx_clean(self, fx, lock_preexisting=False):
        self.assertEqual(fx.mutation_calls(), [])
        if lock_preexisting:
            self.assertTrue(fx.lock_dir.exists())
        else:
            self.assertFalse(fx.lock_dir.exists())

    def test_wifi_and_multiap_install_sequence_and_removal_refused(self):
        for manager in ('apk', 'opkg'):
            with self.subTest(manager=manager):
                fx = self.new_fixture(
                    self.base_packages(),
                    catalog_ids=('speedtest', 'adguard', 'usteer', 'wifi', 'multiap'),
                    manager=manager)
                inv = fx.run(self.exe, 'inventory')
                by_id = {p['id']: p for p in inv['packages']}
                self.assertTrue(by_id['wifi']['available'])
                self.assertEqual(by_id['wifi']['action'], 'install')
                self.assertFalse(by_id['multiap']['available'])
                self.assertIn('Missing dependency: easywrt-wifi', by_id['multiap']['reason'])
                self.assertEqual(by_id['wifi']['state'], 'available')

                review = fx.run(self.exe, 'review', ids=['multiap'])
                self.assertFalse(review['ok'])
                self.assertFalse(review['can_apply'])
                self.assertTrue(any('Missing dependency: easywrt-wifi' in b
                                    for b in review['blockers']), review['blockers'])
                applied = fx.run(self.exe, 'apply', ids=['multiap'], confirm=True)
                self.assertFalse(applied['ok'])
                self.assertIn('Missing dependency: easywrt-wifi', applied['reason'])
                self.assert_fx_clean(fx)

                review = fx.run(self.exe, 'review', ids=['wifi'])
                self.assertTrue(review['ok'], review['blockers'])
                self.assertTrue(review['can_apply'])
                self.assertEqual(review['items'][0]['action'], 'install')
                self.assert_fx_clean(fx)
                applied = fx.run(self.exe, 'apply', ids=['wifi'], confirm=True)
                self.assertTrue(applied['ok'], applied)
                self.assertEqual(applied['operation'], 'install')
                self.assertEqual(applied['ids'], ['wifi'])
                self.assertEqual(fx.packages()['easywrt-wifi'], '1.1.0-r19')
                for path in fx.wifi_files:
                    self.assertTrue(path.exists(), path)
                self.assertFalse(fx.lock_dir.exists())

                inv = fx.run(self.exe, 'inventory')
                self.assertEqual(inv['mode'], 'wifi')
                by_id = {p['id']: p for p in inv['packages']}
                self.assertTrue(by_id['wifi']['installed'])
                self.assertFalse(by_id['wifi']['can_remove'])
                self.assertIn('Only Speed Test', by_id['wifi']['remove_blocker'])
                self.assertTrue(by_id['multiap']['available'])
                self.assertEqual(by_id['multiap']['action'], 'install')

                review = fx.run(self.exe, 'review', ids=['multiap'])
                self.assertTrue(review['ok'], review['blockers'])
                self.assertTrue(review['can_apply'])
                applied = fx.run(self.exe, 'apply', ids=['multiap'], confirm=True)
                self.assertTrue(applied['ok'], applied)
                self.assertEqual(applied['operation'], 'install')
                self.assertEqual(applied['ids'], ['multiap'])
                self.assertEqual(fx.packages()['easywrt-multiap'], '1.1.0-r19')
                for path in fx.multiap_files:
                    self.assertTrue(path.exists(), path)
                self.assertFalse(fx.lock_dir.exists())
                calls_before_removal = len(fx.mutation_calls())

                inv = fx.run(self.exe, 'inventory')
                self.assertEqual(inv['mode'], 'multiap')
                by_id = {p['id']: p for p in inv['packages']}
                self.assertTrue(by_id['multiap']['installed'])
                self.assertFalse(by_id['multiap']['can_remove'])
                self.assertIn('Only Speed Test', by_id['multiap']['remove_blocker'])

                for addon in ('multiap', 'wifi'):
                    review = fx.run(self.exe, 'review', ids=[addon], operation='remove')
                    self.assertFalse(review['ok'])
                    self.assertFalse(review['can_apply'])
                    self.assertTrue(any('Only Speed Test' in b for b in review['blockers']),
                                    review['blockers'])
                    applied = fx.run(self.exe, 'apply', ids=[addon],
                                     operation='remove', confirm=True)
                    self.assertFalse(applied['ok'])
                    self.assertIn('Only Speed Test', applied['reason'])
                    self.assertIn(ADDON_PACKAGES[addon], fx.packages())
                self.assertEqual(len(fx.mutation_calls()), calls_before_removal)
                self.assertFalse(fx.lock_dir.exists())

    def test_wifi_and_multiap_partial_states_and_postconditions(self):
        fx = self.new_fixture(
            self.base_packages(), catalog_ids=('wifi', 'multiap'))
        fx.control.write_text(json.dumps({'mutation': 'partial_files'}))
        applied = fx.run(self.exe, 'apply', ids=['wifi'], confirm=True)
        self.assertFalse(applied['ok'])
        self.assertEqual(applied['error'], 'postcondition_failed')
        self.assertFalse(fx.lock_dir.exists())
        inv = fx.run(self.exe, 'inventory')
        wifi = {p['id']: p for p in inv['packages']}['wifi']
        self.assertEqual(wifi['state'], 'broken')
        self.assertFalse(wifi['can_remove'])
        self.assertIn('Integration files', wifi['reason'])
        review = fx.run(self.exe, 'review', ids=['wifi'])
        self.assertFalse(review['ok'])
        self.assertTrue(any('Integration files' in b for b in review['blockers']))
        blocked = fx.run(self.exe, 'apply', ids=['wifi'], confirm=True)
        self.assertFalse(blocked['ok'])
        self.assertEqual(len(fx.mutation_calls()), 1)

        fx = self.new_fixture(
            self.base_packages(), catalog_ids=('wifi', 'multiap'))
        self.assertTrue(fx.run(self.exe, 'apply', ids=['wifi'], confirm=True)['ok'])
        self.assertTrue(fx.run(self.exe, 'apply', ids=['multiap'], confirm=True)['ok'])
        fx.multiap_files[-1].unlink()
        inv = fx.run(self.exe, 'inventory')
        multiap = {p['id']: p for p in inv['packages']}['multiap']
        self.assertEqual(multiap['state'], 'broken')
        self.assertFalse(multiap['can_remove'])
        self.assertIn('Integration files', multiap['reason'])
        review = fx.run(self.exe, 'review', ids=['multiap'])
        self.assertFalse(review['ok'])
        self.assertTrue(any('Integration files' in b for b in review['blockers']))
        review = fx.run(self.exe, 'review', ids=['multiap'], operation='remove')
        self.assertFalse(review['ok'])
        self.assertTrue(any('Only Speed Test' in b for b in review['blockers']))
        calls = len(fx.mutation_calls())
        blocked = fx.run(self.exe, 'apply', ids=['multiap'], operation='remove', confirm=True)
        self.assertFalse(blocked['ok'])
        self.assertEqual(len(fx.mutation_calls()), calls)
        self.assertFalse(fx.lock_dir.exists())

    def test_adguard_and_usteer_install_remove_apk_and_opkg(self):
        for manager in ('apk', 'opkg'):
            for addon in ('adguard', 'usteer'):
                with self.subTest(manager=manager, addon=addon):
                    fx = self.new_fixture(self.base_packages(addon), manager=manager)
                    pkg = ADDON_PACKAGES[addon]
                    files = fx.addon_files[addon]
                    self.assertEqual(len(files), 8 if addon == 'adguard' else 7)
                    inv = fx.run(self.exe, 'inventory')
                    item = {p['id']: p for p in inv['packages']}[addon]
                    self.assertFalse(item['installed'])
                    self.assertTrue(item['available'])
                    self.assertEqual(item['state'], 'available')
                    self.assertEqual(item['action'], 'install')
                    self.assertFalse(item['can_remove'])
                    review = fx.run(self.exe, 'review', ids=[addon])
                    self.assertTrue(review['ok'], review['blockers'])
                    self.assertTrue(review['can_apply'])
                    self.assertEqual(review['items'][0]['action'], 'install')
                    self.assert_fx_clean(fx)

                    applied = fx.run(self.exe, 'apply', ids=[addon], confirm=True)
                    self.assertTrue(applied['ok'], applied)
                    self.assertEqual(applied['operation'], 'install')
                    self.assertEqual(applied['ids'], [addon])
                    self.assertEqual(fx.packages()[pkg], '1.1.0-r19')
                    for path in files:
                        self.assertTrue(path.exists(), path)
                    self.assertFalse(fx.lock_dir.exists())
                    calls = fx.mutation_calls()
                    self.assertEqual(len(calls), 1)
                    if manager == 'apk':
                        self.assertIn('add', calls[0])
                        self.assertIn(f'{pkg}-1.1.0-r19.apk', calls[0])
                    else:
                        self.assertIn('install', calls[0])
                        self.assertIn(f'{pkg}_1.1.0-r19_all.ipk', calls[0])

                    inv = fx.run(self.exe, 'inventory')
                    item = {p['id']: p for p in inv['packages']}[addon]
                    self.assertTrue(item['installed'])
                    self.assertFalse(item['available'])
                    self.assertEqual(item['state'], 'installed')
                    self.assertEqual(item['action'], 'setup')
                    self.assertTrue(item['can_remove'])
                    review = fx.run(self.exe, 'review', ids=[addon], operation='remove')
                    self.assertTrue(review['ok'], review['blockers'])
                    self.assertTrue(review['can_apply'])
                    self.assertEqual(review['items'][0]['action'], 'remove')

                    removed = fx.run(self.exe, 'apply', ids=[addon], operation='remove', confirm=True)
                    self.assertTrue(removed['ok'], removed)
                    self.assertEqual(removed['operation'], 'remove')
                    self.assertEqual(removed['ids'], [addon])
                    self.assertNotIn(pkg, fx.packages())
                    for path in files:
                        self.assertFalse(path.exists(), path)
                    self.assertFalse(fx.lock_dir.exists())
                    calls = fx.mutation_calls()
                    self.assertEqual(len(calls), 2)
                    if manager == 'apk':
                        self.assertTrue(calls[1].endswith(f'del {pkg}'))
                    else:
                        self.assertTrue(calls[1].endswith(f'remove {pkg}'))

    def test_combined_review_treats_selected_install_dependencies_as_planned(self):
        fx = self.new_fixture(self.base_packages(), catalog_ids=('speedtest', 'adguard', 'usteer', 'wifi', 'multiap'))
        review = fx.run(self.exe, 'review', ids=['wifi', 'multiap'])
        self.assertTrue(review['ok'], review['blockers'])
        self.assertTrue(review['can_apply'])
        self.assertEqual(review['ids'], ['wifi', 'multiap'])
        self.assert_fx_clean(fx)
        single = fx.run(self.exe, 'review', ids=['multiap'])
        self.assertFalse(single['ok'])
        self.assertTrue(any('Missing dependency: easywrt-wifi' in b for b in single['blockers']),
                        single['blockers'])
        combined_usteer = fx.run(self.exe, 'review', ids=['wifi', 'usteer'])
        self.assertTrue(combined_usteer['ok'], combined_usteer['blockers'])
        self.assertTrue(combined_usteer['can_apply'])
        self.assert_fx_clean(fx)
        self.assertEqual(fx.packages(), self.base_packages())

    def test_usteer_requires_wifi_and_refuses_dawn_conflict(self):
        fx = self.new_fixture(self.base_packages(), catalog_ids=('speedtest', 'adguard', 'usteer'))
        review = fx.run(self.exe, 'review', ids=['usteer'])
        self.assertFalse(review['ok'])
        self.assertFalse(review['can_apply'])
        self.assertTrue(any('Missing dependency: easywrt-wifi' in b for b in review['blockers']),
                        review['blockers'])
        applied = fx.run(self.exe, 'apply', ids=['usteer'], confirm=True)
        self.assertFalse(applied['ok'])
        self.assertIn('Missing dependency: easywrt-wifi', applied['reason'])
        self.assert_fx_clean(fx)
        self.assertNotIn('easywrt-addon-usteer', fx.packages())
        for path in fx.addon_files['usteer']:
            self.assertFalse(path.exists())
        # Core-only add-ons do not require easywrt-wifi.
        for addon in ('speedtest', 'adguard'):
            review = fx.run(self.exe, 'review', ids=[addon])
            self.assertTrue(review['ok'], (addon, review['blockers']))
            self.assertTrue(review['can_apply'])

        no_conflict = [
            None,
            "config dawn 'dawn'\n\toption enabled '0'\n",
            "config dawn 'dawn'\n\toption enabled 'false'\n",
            "config dawn 'dawn'\n\toption enabled 'off'\n",
            "config dawn 'dawn'\n\toption enabled 'no'\n",
        ]
        conflict = [
            "config dawn 'dawn'\n\toption enabled '1'\n",
            "config dawn 'dawn'\n\toption enabled 'on'\n",
            "config dawn 'dawn'\n\toption something '1'\n",
            "config dawn 'dawn'\n",
        ]
        for text in no_conflict:
            with self.subTest(dawn=text):
                f = self.new_fixture(self.base_packages('usteer'))
                if text is not None:
                    f.dawn_config.write_text(text)
                r = f.run(self.exe, 'review', ids=['usteer'])
                self.assertTrue(r['ok'], r['blockers'])
                self.assertTrue(r['can_apply'])
                self.assert_fx_clean(f)
        for text in conflict:
            with self.subTest(dawn=text):
                f = self.new_fixture(self.base_packages('usteer'))
                f.dawn_config.write_text(text)
                r = f.run(self.exe, 'review', ids=['usteer'])
                self.assertFalse(r['ok'])
                self.assertFalse(r['can_apply'])
                self.assertTrue(any('DAWN' in b for b in r['blockers']), r['blockers'])
                a = f.run(self.exe, 'apply', ids=['usteer'], confirm=True)
                self.assertFalse(a['ok'])
                self.assertIn('DAWN', a['reason'])
                self.assert_fx_clean(f)
                self.assertNotIn('easywrt-addon-usteer', f.packages())
                for path in f.addon_files['usteer']:
                    self.assertFalse(path.exists())

        # Removal of an installed integration is not blocked by DAWN config.
        f = self.new_fixture(self.base_packages('usteer'))
        f.install_usteer()
        f.dawn_config.write_text(conflict[0])
        r = f.run(self.exe, 'review', ids=['usteer'], operation='remove')
        self.assertTrue(r['ok'], r['blockers'])
        self.assertTrue(r['can_apply'])
        a = f.run(self.exe, 'apply', ids=['usteer'], operation='remove', confirm=True)
        self.assertTrue(a['ok'], a)

    def test_adguard_removal_safety_blocks_without_mutation(self):
        cases = [
            ('lock', lambda fx: (fx.adguard_lock.parent.mkdir(parents=True, exist_ok=True),
                                 fx.adguard_lock.write_text('locked\n')), 'account change'),
            ('access', lambda fx: (fx.adguard_access.parent.mkdir(parents=True, exist_ok=True),
                                   fx.adguard_access.write_text('{}\n')), 'EasyWRT access'),
            ('account', lambda fx: fx.adguard_config.write_text(
                'users:\n  - name: admin\n  - name: easywrt_ab12\n'), 'EasyWRT-created AdGuard Home account'),
            ('unreadable', lambda fx: (fx.adguard_config.write_text('users:\n'),
                                       fx.adguard_config.chmod(0)), 'configuration could not be checked'),
            ('non-file', lambda fx: fx.adguard_config.mkdir(), 'configuration could not be checked'),
            ('broken-symlink', lambda fx: os.symlink(str(fx.tmp / 'missing-yaml'), fx.adguard_config),
             'configuration could not be checked'),
        ]
        for name, setup, expected in cases:
            with self.subTest(case=name):
                fx = self.new_fixture(self.base_packages(), catalog_ids=('adguard',))
                fx.install_adguard()
                setup(fx)
                before_pkgs = fx.packages()
                before_files = {p: p.read_bytes() for p in fx.adguard_files if p.exists()}
                before_cfg = None
                if fx.adguard_config.is_file():
                    try:
                        before_cfg = fx.adguard_config.read_bytes()
                    except PermissionError:
                        before_cfg = None
                inv = fx.run(self.exe, 'inventory')
                item = {p['id']: p for p in inv['packages']}['adguard']
                self.assertTrue(item['installed'])
                self.assertFalse(item['can_remove'])
                r = fx.run(self.exe, 'review', ids=['adguard'], operation='remove')
                self.assertFalse(r['ok'])
                self.assertFalse(r['can_apply'])
                self.assertTrue(any(expected in b for b in r['blockers']), (expected, r['blockers']))
                a = fx.run(self.exe, 'apply', ids=['adguard'], operation='remove', confirm=True)
                self.assertFalse(a['ok'])
                self.assertTrue(any(expected in b for b in a['blockers']), (expected, a['blockers']))
                self.assert_fx_clean(fx)
                self.assertEqual(fx.packages(), before_pkgs)
                for path in fx.adguard_files:
                    self.assertTrue(path.exists(), path)
                if before_cfg is not None:
                    self.assertEqual(fx.adguard_config.read_bytes(), before_cfg)
                if fx.adguard_config.exists() and fx.adguard_config.is_file():
                    try:
                        fx.adguard_config.chmod(0o600)
                    except OSError:
                        pass

        # Readable config without an EasyWRT account can be removed.
        fx = self.new_fixture(self.base_packages(), catalog_ids=('adguard',))
        fx.install_adguard()
        fx.adguard_config.write_text('users:\n  - name: admin\n')
        inv = fx.run(self.exe, 'inventory')
        item = {p['id']: p for p in inv['packages']}['adguard']
        self.assertTrue(item['can_remove'])
        r = fx.run(self.exe, 'review', ids=['adguard'], operation='remove')
        self.assertTrue(r['ok'], r['blockers'])
        a = fx.run(self.exe, 'apply', ids=['adguard'], operation='remove', confirm=True)
        self.assertTrue(a['ok'], a)
        self.assertNotIn('easywrt-addon-adguard', fx.packages())
        self.assertTrue(fx.adguard_config.exists())

    def test_adguard_and_usteer_inventory_setup_states_read_only(self):
        for addon in ('adguard', 'usteer'):
            with self.subTest(addon=addon):
                fx = self.new_fixture(self.base_packages(addon))
                fx.install_addon(addon)
                cfg = fx.adguard_config if addon == 'adguard' else fx.usteer_config
                init = fx.adguard_init if addon == 'adguard' else fx.usteer_init
                binary = fx.adguard_bin if addon == 'adguard' else fx.usteer_bin
                calls_before = fx.calls.read_text() if fx.calls.exists() else ''
                inv = fx.run(self.exe, 'inventory')
                item = {p['id']: p for p in inv['packages']}[addon]
                self.assertEqual(item['action'], 'setup')
                self.assertIn('service or configuration', item['reason'])
                self.assertTrue(item['can_remove'])
                self.assertTrue(item['route'])
                self.assertFalse(fx.mutated.exists())

                # Disabled service (config + init script) is a read-only open state.
                cfg.write_text("config test 'x'\n")
                init.write_text('#!/bin/sh\n')
                init.chmod(0o700)
                inv = fx.run(self.exe, 'inventory')
                item = {p['id']: p for p in inv['packages']}[addon]
                self.assertEqual(item['action'], 'open')
                self.assertIsNone(item['reason'])

                # Running daemon state is not guessed and remains read-only.
                (fx.tmp / 'run-state').write_text('running\n')
                inv = fx.run(self.exe, 'inventory')
                item = {p['id']: p for p in inv['packages']}[addon]
                self.assertEqual(item['action'], 'open')

                # External daemon (config + binary, no init script) is also open.
                init.unlink()
                binary.write_text('#!/bin/sh\n')
                binary.chmod(0o700)
                inv = fx.run(self.exe, 'inventory')
                item = {p['id']: p for p in inv['packages']}[addon]
                self.assertEqual(item['action'], 'open')
                self.assertIsNone(item['reason'])
                self.assertFalse(fx.mutated.exists())
                calls = fx.calls.read_text().splitlines()
                for call in calls:
                    self.assertTrue(call.startswith(('info ', 'list -I ', 'status ', '-Pk ')), call)
                self.assertEqual(calls[:len(calls_before.splitlines())] if calls_before else [], calls_before.splitlines() if calls_before else [])

    def test_adguard_and_usteer_partial_and_mismatched_states_refuse_mutation(self):
        for addon in ('adguard', 'usteer'):
            pkg = ADDON_PACKAGES[addon]
            files = None
            with self.subTest(addon=addon, case='partial-files-only'):
                fx = self.new_fixture(self.base_packages(addon))
                files = fx.addon_files[addon]
                for path in files[:2]:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text('// fixture\n')
                inv = fx.run(self.exe, 'inventory')
                item = {p['id']: p for p in inv['packages']}[addon]
                self.assertEqual(item['state'], 'broken')
                self.assertEqual(item['action'], 'unavailable')
                self.assertIsNone(item['route'])
                self.assertIn('Integration files', item['reason'])
                self.assertIn('incomplete', item['reason'])
                self.assertFalse(item['can_remove'])
                for op in ('install', 'remove'):
                    r = fx.run(self.exe, 'review', ids=[addon], operation=op)
                    self.assertFalse(r['ok'])
                    self.assertFalse(r['can_apply'])
                    self.assertTrue(any('incomplete' in b for b in r['blockers']), r['blockers'])
                    args = {'ids': [addon], 'confirm': True}
                    if op == 'remove':
                        args['operation'] = 'remove'
                    a = fx.run(self.exe, 'apply', **args)
                    self.assertFalse(a['ok'])
                    self.assert_fx_clean(fx)
                self.assertNotIn(pkg, fx.packages())
                for path in files[:2]:
                    self.assertTrue(path.exists())

            with self.subTest(addon=addon, case='partial-with-package'):
                fx = self.new_fixture(self.base_packages(addon))
                fx.install_addon(addon)
                files = fx.addon_files[addon]
                files[-1].unlink()
                inv = fx.run(self.exe, 'inventory')
                item = {p['id']: p for p in inv['packages']}[addon]
                self.assertEqual(item['state'], 'broken')
                self.assertEqual(item['action'], 'unavailable')
                self.assertFalse(item['can_remove'])
                r = fx.run(self.exe, 'review', ids=[addon], operation='remove')
                self.assertFalse(r['ok'])
                self.assertTrue(any('incomplete' in b for b in r['blockers']), r['blockers'])
                a = fx.run(self.exe, 'apply', ids=[addon], operation='remove', confirm=True)
                self.assertFalse(a['ok'])
                self.assert_fx_clean(fx)
                self.assertIn(pkg, fx.packages())
                for path in files[:-1]:
                    self.assertTrue(path.exists())

            with self.subTest(addon=addon, case='package-only-mismatch'):
                pkgs = self.base_packages(addon)
                pkgs[pkg] = '1.1.0-r19'
                fx = self.new_fixture(pkgs)
                inv = fx.run(self.exe, 'inventory')
                item = {p['id']: p for p in inv['packages']}[addon]
                self.assertTrue(item['installed'])
                self.assertEqual(item['state'], 'broken')
                self.assertEqual(item['action'], 'unavailable')
                self.assertIsNone(item['route'])
                self.assertIn('Files are missing. Update EasyWRT to restore them.', item['reason'])
                self.assertFalse(item['can_remove'])
                for op in ('install', 'remove'):
                    r = fx.run(self.exe, 'review', ids=[addon], operation=op)
                    self.assertFalse(r['ok'])
                    self.assertFalse(r['can_apply'])
                    self.assertTrue(any('Integration files are missing' in b for b in r['blockers']), r['blockers'])
                    args = {'ids': [addon], 'confirm': True}
                    if op == 'remove':
                        args['operation'] = 'remove'
                    a = fx.run(self.exe, 'apply', **args)
                    self.assertFalse(a['ok'])
                    self.assert_fx_clean(fx)
                self.assertIn(pkg, fx.packages())

            with self.subTest(addon=addon, case='files-only-mismatch'):
                fx = self.new_fixture(self.base_packages(addon))
                fx.install_integration(addon)
                inv = fx.run(self.exe, 'inventory')
                item = {p['id']: p for p in inv['packages']}[addon]
                self.assertTrue(item['installed'])
                self.assertFalse(item['can_remove'])
                r = fx.run(self.exe, 'review', ids=[addon])
                self.assertFalse(r['ok'])
                self.assertFalse(r['can_apply'])
                self.assertTrue(any('package is not installed' in b for b in r['blockers']),
                                r['blockers'])
                a = fx.run(self.exe, 'apply', ids=[addon], confirm=True)
                self.assertFalse(a['ok'])
                self.assert_fx_clean(fx)
                self.assertNotIn(pkg, fx.packages())

    def test_adguard_and_usteer_catalog_subset_unknown_and_artifact_gates(self):
        # A catalog may contain any subset of the three known add-ons.
        fx = self.new_fixture(self.base_packages('usteer'), catalog_ids=('speedtest', 'adguard'))
        inv = fx.run(self.exe, 'inventory')
        by_id = {p['id']: p for p in inv['packages']}
        self.assertTrue(by_id['speedtest']['available'])
        self.assertTrue(by_id['adguard']['available'])
        self.assertFalse(by_id['usteer']['available'])
        self.assertEqual(by_id['usteer']['action'], 'unavailable')
        self.assertIn('not available in the signed pilot catalog', by_id['usteer']['reason'])
        r = fx.run(self.exe, 'review', ids=['usteer'])
        self.assertFalse(r['ok'])
        self.assertTrue(any('not available in the signed pilot catalog' in b for b in r['blockers']))
        a = fx.run(self.exe, 'apply', ids=['usteer'], confirm=True)
        self.assertFalse(a['ok'])
        self.assertIn('not available in the signed pilot catalog', a['reason'])
        self.assert_fx_clean(fx)
        r = fx.run(self.exe, 'review', ids=['adguard'])
        self.assertTrue(r['ok'], r['blockers'])
        a = fx.run(self.exe, 'apply', ids=['adguard'], confirm=True)
        self.assertTrue(a['ok'], a)

        # Unknown package ID in the signed catalog is invalid metadata.
        fx = self.new_fixture(self.base_packages())
        doc = fx.build_catalog(packages=('speedtest', 'adguard', 'usteer'))
        doc['packages']['bogus'] = doc['packages']['speedtest']
        fx.write_catalog(doc)
        r = fx.run(self.exe, 'review', ids=['adguard'])
        self.assertFalse(r['ok'])
        self.assertFalse(r['can_apply'])
        self.assertTrue(any('catalog is invalid' in b for b in r['blockers']), r['blockers'])
        a = fx.run(self.exe, 'apply', ids=['adguard'], confirm=True)
        self.assertFalse(a['ok'])
        self.assertEqual(a['error'], 'install_unavailable')
        self.assert_fx_clean(fx)

        # Metadata validation covers every known add-on entry.
        for addon in ('adguard', 'usteer'):
            fx = self.new_fixture(self.base_packages(addon), catalog_ids=('speedtest', 'adguard', 'usteer'))
            mutations = [
                lambda d: d['packages'][addon].__setitem__('package', 'easywrt-evil'),
                lambda d: d['packages'][addon].__setitem__('depends', 'luci-theme-easywrt'),
                lambda d: d['packages'][addon].pop('depends'),
                lambda d: d['packages'][addon].__setitem__('depends', None),
                lambda d: d['packages'][addon]['apk'].__setitem__('file', '../evil.apk'),
                lambda d: d['packages'][addon]['ipk'].__setitem__('file', 'wrong.ipk'),
                lambda d: d['packages'][addon]['apk'].__setitem__('sha256', 'zz'),
                lambda d: d['packages'][addon]['ipk'].__setitem__('sha256', '0' * 63),
                lambda d: d['packages'][addon]['apk'].__setitem__('size', 0),
                lambda d: d['packages'][addon]['ipk'].__setitem__('size', 20 * 1024 * 1024 + 1),
                lambda d: d['packages'][addon]['apk'].__setitem__('arch', 'bad arch'),
                lambda d: d['packages'][addon].__setitem__('version', '1.1.0'),
            ]
            for index, mutate in enumerate(mutations):
                with self.subTest(addon=addon, mutation=index):
                    doc = fx.build_catalog(packages=('speedtest', 'adguard', 'usteer'))
                    mutate(doc)
                    fx.write_catalog(doc)
                    r = fx.run(self.exe, 'review', ids=[addon])
                    self.assertFalse(r['ok'])
                    self.assertTrue(any('catalog is invalid' in b for b in r['blockers']),
                                    (index, r['blockers']))
                    a = fx.run(self.exe, 'apply', ids=[addon], confirm=True)
                    self.assertFalse(a['ok'])
                    self.assert_fx_clean(fx)

        # Digest and missing-file checks apply to both new add-ons and formats.
        for addon in ('adguard', 'usteer'):
            for manager in ('apk', 'opkg'):
                with self.subTest(addon=addon, manager=manager, gate='digest'):
                    fx = self.new_fixture(self.base_packages(addon), manager=manager)
                    pkg = ADDON_PACKAGES[addon]
                    name = (f'{pkg}-1.1.0-r19.apk' if manager == 'apk'
                            else f'{pkg}_1.1.0-r19_all.ipk')
                    artifact = fx.addons_dir / name
                    data = bytearray(artifact.read_bytes())
                    data[-1] ^= 1
                    artifact.write_bytes(bytes(data))
                    r = fx.run(self.exe, 'review', ids=[addon])
                    self.assertFalse(r['ok'])
                    self.assertTrue(any('does not match the signed catalog' in b for b in r['blockers']),
                                    r['blockers'])
                    a = fx.run(self.exe, 'apply', ids=[addon], confirm=True)
                    self.assertFalse(a['ok'])
                    self.assert_fx_clean(fx)
                with self.subTest(addon=addon, manager=manager, gate='missing'):
                    fx = self.new_fixture(self.base_packages(addon), manager=manager)
                    pkg = ADDON_PACKAGES[addon]
                    name = (f'{pkg}-1.1.0-r19.apk' if manager == 'apk'
                            else f'{pkg}_1.1.0-r19_all.ipk')
                    (fx.addons_dir / name).unlink()
                    r = fx.run(self.exe, 'review', ids=[addon])
                    self.assertFalse(r['ok'])
                    self.assertTrue(any('package file is unavailable' in b for b in r['blockers']),
                                    r['blockers'])
                    a = fx.run(self.exe, 'apply', ids=[addon], confirm=True)
                    self.assertFalse(a['ok'])
                    self.assert_fx_clean(fx)

        # Bad catalog signature blocks the new add-ons too.
        fx = self.new_fixture(self.base_packages())
        fx.write_catalog(fx.build_catalog(packages=('speedtest', 'adguard', 'usteer')), sig='bad')
        for addon in ('adguard', 'usteer'):
            r = fx.run(self.exe, 'review', ids=[addon])
            self.assertFalse(r['ok'])
            self.assertTrue(any('signature is not valid' in b for b in r['blockers']))
            a = fx.run(self.exe, 'apply', ids=[addon], confirm=True)
            self.assertFalse(a['ok'])
        self.assert_fx_clean(fx)

        # Removing an installed add-on needs its catalog entry.
        fx = self.new_fixture(self.base_packages(), catalog_ids=('speedtest',))
        fx.install_adguard()
        r = fx.run(self.exe, 'review', ids=['adguard'], operation='remove')
        self.assertFalse(r['ok'])
        self.assertTrue(any('not available in the signed pilot catalog' in b for b in r['blockers']))
        a = fx.run(self.exe, 'apply', ids=['adguard'], operation='remove', confirm=True)
        self.assertFalse(a['ok'])
        self.assert_fx_clean(fx)
        self.assertIn('easywrt-addon-adguard', fx.packages())

    def test_adguard_and_usteer_preconditions_locks_and_postconditions(self):
        for addon in ('adguard', 'usteer'):
            pkg = ADDON_PACKAGES[addon]
            def blocked_case(mutate_doc=None, setup=None, after=None, expected='',
                             operation='install', lock_preexisting=False):
                fx = self.new_fixture(self.base_packages(addon))
                if setup:
                    setup(fx)
                if mutate_doc or after:
                    doc = fx.build_catalog(packages=('speedtest', 'adguard', 'usteer'))
                    if mutate_doc:
                        mutate_doc(doc)
                    fx.write_catalog(doc)
                if after:
                    after(fx)
                r = fx.run(self.exe, 'review', ids=[addon], operation=operation)
                self.assertFalse(r['ok'], (addon, expected, r))
                self.assertFalse(r['can_apply'])
                self.assertTrue(any(expected in b for b in r['blockers']),
                                (addon, expected, r['blockers']))
                args = {'ids': [addon], 'confirm': True}
                if operation != 'install':
                    args['operation'] = operation
                a = fx.run(self.exe, 'apply', **args)
                self.assertFalse(a['ok'])
                self.assert_fx_clean(fx, lock_preexisting)
                if operation == 'remove':
                    self.assertIn(pkg, fx.packages())
                    for path in fx.addon_files[addon]:
                        self.assertTrue(path.exists())
                else:
                    self.assertNotIn(pkg, fx.packages())

            with self.subTest(addon=addon, case='core version'):
                blocked_case(setup=lambda fx: fx.set_packages({'luci-theme-easywrt': '1.1.0-r18'}),
                             expected='requires EasyWRT core 1.1.0-r19')
            with self.subTest(addon=addon, case='core missing'):
                blocked_case(setup=lambda fx: fx.set_packages({}), expected='EasyWRT core')
            with self.subTest(addon=addon, case='wrong format'):
                def setup_format(fx):
                    fx.apk.unlink()
                def mutate_format(doc):
                    del doc['packages'][addon]['ipk']
                    del doc['recovery']['ipk']
                blocked_case(setup=setup_format, mutate_doc=mutate_format,
                             expected='compatible package format')
            with self.subTest(addon=addon, case='wrong arch'):
                def mutate_arch(doc):
                    doc['packages'][addon]['apk']['arch'] = 'x86_64'
                    doc['packages'][addon]['ipk']['arch'] = 'x86_64'
                blocked_case(mutate_doc=mutate_arch, expected='architecture is not compatible')
            with self.subTest(addon=addon, case='overlay space'):
                blocked_case(setup=lambda fx: fx.df_tool(storage=0, tmp=100000),
                             expected='Not enough free space on /overlay')
            with self.subTest(addon=addon, case='tmp space'):
                blocked_case(setup=lambda fx: fx.df_tool(storage=100000, tmp=0),
                             expected='Not enough free space on /tmp')
            with self.subTest(addon=addon, case='opkg lock'):
                blocked_case(setup=lambda fx: fx.hold_opkg_lock(),
                             expected='package manager is busy')
            with self.subTest(addon=addon, case='apk lock'):
                blocked_case(setup=lambda fx: fx.hold_apk_lock(),
                             expected='package manager is busy')
            with self.subTest(addon=addon, case='update job'):
                def setup_update(fx):
                    fx.update_job.write_text(json.dumps({'id': 'u1', 'done': False}))
                blocked_case(setup=setup_update, expected='update is in progress')
            with self.subTest(addon=addon, case='shared lock'):
                blocked_case(setup=lambda fx: fx.lock_dir.mkdir(),
                             expected='add-on operation is in progress', lock_preexisting=True)
            with self.subTest(addon=addon, case='recovery missing'):
                def after_recovery(fx):
                    (fx.addons_dir / 'luci-theme-easywrt-1.1.0-r19.apk').unlink()
                blocked_case(after=after_recovery, expected='recovery package is unavailable')
            with self.subTest(addon=addon, case='offline'):
                blocked_case(setup=lambda fx: fx.offline.write_text('offline\n'), expected='offline')
            with self.subTest(addon=addon, case='remove package lock'):
                blocked_case(setup=lambda fx: (fx.install_addon(addon), fx.hold_apk_lock()),
                             expected='package manager is busy', operation='remove')
            with self.subTest(addon=addon, case='remove update job'):
                def setup_remove_update(fx):
                    fx.install_addon(addon)
                    fx.update_job.write_text(json.dumps({'id': 'u2', 'done': False}))
                blocked_case(setup=setup_remove_update, expected='update is in progress',
                             operation='remove')

            for case, mode, op, expected in [
                ('install fail', 'fail', 'install', 'package_manager_failed'),
                ('install noop', 'noop', 'install', 'postcondition_failed'),
                ('install wrong version', 'wrong_version', 'install', 'postcondition_failed'),
                ('install partial files', 'partial_files', 'install', 'postcondition_failed'),
            ]:
                with self.subTest(addon=addon, case=case):
                    fx = self.new_fixture(self.base_packages(addon))
                    fx.control.write_text(json.dumps({'mutation': mode}))
                    a = fx.run(self.exe, 'apply', ids=[addon], confirm=True)
                    self.assertFalse(a['ok'])
                    self.assertEqual(a['error'], expected)
                    self.assertFalse(fx.lock_dir.exists())
                    self.assertEqual(len(fx.mutation_calls()), 1)

            for case, mode, expected in [
                ('remove fail', 'fail', 'package_manager_failed'),
                ('remove noop', 'noop', 'postcondition_failed'),
                ('remove leftover file', 'leftover_file', 'postcondition_failed'),
            ]:
                with self.subTest(addon=addon, case=case):
                    fx = self.new_fixture(self.base_packages(addon))
                    fx.install_addon(addon)
                    fx.control.write_text(json.dumps({'mutation': mode}))
                    a = fx.run(self.exe, 'apply', ids=[addon], operation='remove', confirm=True)
                    self.assertFalse(a['ok'])
                    self.assertEqual(a['error'], expected)
                    self.assertFalse(fx.lock_dir.exists())
                    self.assertEqual(len(fx.mutation_calls()), 1)

    def test_confirm_allowlist_and_single_id_for_adguard_usteer(self):
        fx = self.new_fixture(self.base_packages('usteer'))
        for addon in ('adguard', 'usteer'):
            for args in [
                {'ids': [addon]},
                {'ids': [addon], 'confirm': False},
                {'ids': [addon], 'confirm': 'true'},
            ]:
                with self.subTest(addon=addon, args=args):
                    res = fx.run(self.exe, 'apply', **args)
                    self.assertFalse(res['ok'])
                    self.assertEqual(res['error'], 'confirmation_required')
                    self.assertIn('Confirm', res['reason'])
            with self.subTest(addon=addon, case='single-id-only'):
                res = fx.run(self.exe, 'apply', ids=['adguard', 'usteer'], confirm=True)
                self.assertFalse(res['ok'])
                self.assertEqual(res['error'], 'unsupported')
                res = fx.run(self.exe, 'apply', ids=[], confirm=True)
                self.assertFalse(res['ok'])
                self.assertEqual(res['error'], 'unsupported')
            with self.subTest(addon=addon, case='invalid-id'):
                res = fx.run(self.exe, 'apply', ids=['bogus'], confirm=True)
                self.assertFalse(res['ok'])
                self.assertEqual(res['error'], 'invalid_id')
                res = fx.run(self.exe, 'apply', ids=[addon], operation='upgrade', confirm=True)
                self.assertFalse(res['ok'])
                self.assertEqual(res['error'], 'invalid_operation')
        self.assert_fx_clean(fx)
        self.assertEqual(fx.packages(), self.base_packages('usteer'))

        # Non-optional IDs still require a catalog entry and cannot be removed here.
        res = fx.run(self.exe, 'apply', ids=['multiap'], confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'blocked')
        self.assertIn('not available in the signed pilot catalog', res['reason'])
        r = fx.run(self.exe, 'review', ids=['multiap'])
        self.assertFalse(r['ok'])
        self.assertTrue(any('not available in the signed pilot catalog' in b
                            for b in r['blockers']))
        res = fx.run(self.exe, 'apply', ids=['multiap'], operation='remove', confirm=True)
        self.assertFalse(res['ok'])
        self.assertEqual(res['error'], 'invalid_id')
        r = fx.run(self.exe, 'review', ids=['multiap'], operation='remove')
        self.assertFalse(r['ok'])
        self.assertTrue(any('Only Speed Test, AdGuard Home and uSteer can be removed' in b
                            for b in r['blockers']))
        self.assert_fx_clean(fx)


    def test_remove_ignores_install_space_and_missing_overlay_uses_root(self):
        # Safe removal is not blocked by low free space.
        fx = self.new_fixture(self.base_packages(), catalog_ids=('adguard',))
        fx.install_adguard()
        fx.df_tool(storage=0, tmp=0, root=0)
        inv = fx.run(self.exe, 'inventory')
        item = {p['id']: p for p in inv['packages']}['adguard']
        self.assertTrue(item['can_remove'])
        self.assertIsNone(item['remove_blocker'])
        r = fx.run(self.exe, 'review', ids=['adguard'], operation='remove')
        self.assertTrue(r['ok'], r['blockers'])
        self.assertTrue(r['can_apply'])
        a = fx.run(self.exe, 'apply', ids=['adguard'], operation='remove', confirm=True)
        self.assertTrue(a['ok'], a)
        self.assertNotIn('easywrt-addon-adguard', fx.packages())

        # When /overlay is absent, the writable root is measured instead.
        fx = self.new_fixture(self.base_packages())
        fx.overlay.rmdir()
        fx.df_tool(storage=0, tmp=100000, root=100000)
        inv = fx.run(self.exe, 'inventory')
        self.assertEqual(inv['capabilities']['free_kb'], 100000)
        self.assertTrue(inv['capabilities']['install'])
        self.assertTrue(any(c == '-Pk /' for c in fx.calls.read_text().splitlines()))
        r = fx.run(self.exe, 'review', ids=['speedtest'])
        self.assertTrue(r['ok'], r['blockers'])
        self.assertTrue(r['can_apply'])

        fx = self.new_fixture(self.base_packages())
        fx.overlay.rmdir()
        fx.df_tool(storage=100000, tmp=100000, root=0)
        r = fx.run(self.exe, 'review', ids=['speedtest'])
        self.assertFalse(r['ok'])
        self.assertTrue(any('Not enough free space' in b for b in r['blockers']), r['blockers'])
        a = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
        self.assertFalse(a['ok'])
        self.assert_fx_clean(fx)

    def test_aggregate_install_space_and_no_mutation_on_refusal(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        fx = Fixture(Path(folder.name))
        fx.df_tool(storage=100, tmp=100)
        doc = fx.build_catalog(packages=('speedtest', 'adguard'),
                               speedtest_bytes=b's' * 60000,
                               package_bytes={'adguard': b'a' * 60000})
        fx.write_catalog(doc)
        # Each package fits alone (about 59 KB), but both together need about 118 KB.
        single = fx.run(self.exe, 'review', ids=['speedtest'])
        self.assertTrue(single['ok'], single['blockers'])
        self.assertTrue(single['can_apply'])
        both = fx.run(self.exe, 'review', ids=['speedtest', 'adguard'])
        self.assertFalse(both['ok'])
        self.assertFalse(both['can_apply'])
        self.assertTrue(any('Not enough free space on /overlay' in b for b in both['blockers']),
                        both['blockers'])
        self.assert_fx_clean(fx)
        self.assertEqual(fx.packages(), {'luci-theme-easywrt': '1.1.0-r19'})
        a = fx.run(self.exe, 'apply', ids=['speedtest', 'adguard'], confirm=True)
        self.assertFalse(a['ok'])
        self.assert_fx_clean(fx)

    def test_idle_native_locks_are_not_busy_and_never_removed(self):
        for manager in ('apk', 'opkg'):
            with self.subTest(manager=manager):
                fx = self.new_fixture(self.base_packages(), manager=manager)
                lock = fx.apk_lock if manager == 'apk' else fx.opkg_lock
                lock.write_text('idle persistent lock\n')
                inv = fx.run(self.exe, 'inventory')
                self.assertTrue(inv['capabilities']['install'], inv['capabilities'])
                r = fx.run(self.exe, 'review', ids=['speedtest'])
                self.assertTrue(r['ok'], r['blockers'])
                a = fx.run(self.exe, 'apply', ids=['speedtest'], confirm=True)
                self.assertTrue(a['ok'], a)
                self.assertTrue(lock.exists())
                self.assertEqual(lock.read_text(), 'idle persistent lock\n')

    def test_update_semantics_are_advertised_and_applied_through_catalog(self):
        fx = self.new_fixture({'luci-theme-easywrt': '1.1.0-r19',
                               'easywrt-addon-speedtest': '1.1.0-r18'})
        fx.install_integration('speedtest')
        inv = fx.run(self.exe, 'inventory')
        item = {p['id']: p for p in inv['packages']}['speedtest']
        self.assertTrue(item['installed'])
        self.assertEqual(item['version'], '1.1.0-r18')
        self.assertTrue(item['update_available'])
        self.assertEqual(item['action'], 'update')
        self.assertEqual(item['health'], 'ok')
        for op in ('upgrade',):
            r = fx.run(self.exe, 'review', ids=['speedtest'], operation=op)
            self.assertFalse(r['ok'])
            self.assertFalse(r['can_apply'])
            self.assertTrue(any('Unsupported' in b for b in r['blockers']), r['blockers'])
            a = fx.run(self.exe, 'apply', ids=['speedtest'], operation=op, confirm=True)
            self.assertFalse(a['ok'])
            self.assertEqual(a['error'], 'invalid_operation')
        r = fx.run(self.exe, 'review', ids=['speedtest'])
        self.assertFalse(r['ok'])
        self.assertTrue(any('already installed' in b for b in r['blockers']), r['blockers'])
        r = fx.run(self.exe, 'review', ids=['speedtest'], operation='update')
        self.assertTrue(r['ok'], r['blockers'])
        self.assertTrue(r['can_apply'])
        self.assertEqual(r['operation'], 'update')
        a = fx.run(self.exe, 'apply', ids=['speedtest'], operation='update', confirm=True)
        self.assertTrue(a['ok'], a)
        self.assertEqual(a['operation'], 'update')
        self.assertEqual(fx.packages()['easywrt-addon-speedtest'], '1.1.0-r19')
        inv = fx.run(self.exe, 'inventory')
        item = {p['id']: p for p in inv['packages']}['speedtest']
        self.assertFalse(item['update_available'])
        self.assertEqual(item['version'], '1.1.0-r19')
        r = fx.run(self.exe, 'review', ids=['speedtest'], operation='update')
        self.assertFalse(r['ok'])
        self.assertTrue(any('up to date' in b for b in r['blockers']), r['blockers'])
        a = fx.run(self.exe, 'apply', ids=['speedtest'], operation='update', confirm=True)
        self.assertFalse(a['ok'])
        self.assertIn('up to date', a['reason'])
        self.assertEqual(len(fx.mutation_calls()), 1)
        self.assertFalse(fx.lock_dir.exists())
        self.assertEqual(fx.packages()['easywrt-addon-speedtest'], '1.1.0-r19')

    def test_new_module_catalog_and_old_catalog_compatibility(self):
        all_ids = tuple(ADDON_PACKAGES)
        fx = self.new_fixture(self.base_packages(), catalog_ids=all_ids)
        inv = fx.run(self.exe, 'inventory')
        by_id = {p['id']: p for p in inv['packages']}
        self.assertEqual(set(by_id), set(all_ids))
        for addon in ('traffic', 'latency', 'clientid', 'dns-activity', 'history', 'analytics', 'sqm', 'vpn', 'multiwan', 'notify', 'parental', 'admins'):
            item = by_id[addon]
            self.assertTrue(item['available'], (addon, item))
            self.assertEqual(item['action'], 'install')
            self.assertEqual(item['state'], 'available')
            self.assertEqual(item['health'], 'not_installed')
            self.assertFalse(item['update_available'])
            self.assertFalse(item['can_remove'])
        for addon, dep in (('chanai', 'easywrt-wifi'), ('cloud', 'easywrt-addon-storage')):
            item = by_id[addon]
            self.assertFalse(item['available'])
            self.assertEqual(item['action'], 'unavailable')
            self.assertIn('Missing dependency: ' + dep, item['reason'])
        self.assertEqual(by_id['chanai']['dependencies'], ['wifi'])
        self.assertEqual(by_id['cloud']['dependencies'], ['storage'])
        self.assertEqual(by_id['history']['dependencies'], [])

        # Older catalog sets keep their exact inventory shape with no phantom
        # warnings for modules that catalog does not offer.
        old_ids = ('speedtest', 'adguard', 'usteer', 'wifi', 'multiap')
        fx2 = self.new_fixture(self.base_packages(), catalog_ids=old_ids)
        inv2 = fx2.run(self.exe, 'inventory')
        self.assertEqual({p['id'] for p in inv2['packages']}, set(old_ids))
        for item in inv2['packages']:
            self.assertNotEqual(item['state'], 'broken', item)
            self.assertNotEqual(item.get('health'), 'broken', item)

        # Unknown catalog keys are still rejected before any mutation.
        doc = fx.build_catalog(packages=all_ids)
        doc['packages']['bogus'] = doc['packages']['traffic']
        fx.write_catalog(doc)
        r = fx.run(self.exe, 'review', ids=['traffic'])
        self.assertFalse(r['ok'])
        self.assertTrue(any('catalog is invalid' in b for b in r['blockers']), r['blockers'])
        a = fx.run(self.exe, 'apply', ids=['traffic'], confirm=True)
        self.assertFalse(a['ok'])
        self.assert_fx_clean(fx)

    def test_new_module_dependencies_removal_conflicts_and_artifacts(self):
        fx = self.new_fixture(self.base_packages(), catalog_ids=tuple(ADDON_PACKAGES))
        # chanai requires Wi-Fi.
        r = fx.run(self.exe, 'review', ids=['chanai'])
        self.assertFalse(r['ok'])
        self.assertTrue(any('Missing dependency: easywrt-wifi' in b for b in r['blockers']))
        a = fx.run(self.exe, 'apply', ids=['chanai'], confirm=True)
        self.assertFalse(a['ok'])
        self.assertIn('Missing dependency: easywrt-wifi', a['reason'])
        self.assert_fx_clean(fx)
        self.assertTrue(fx.run(self.exe, 'apply', ids=['wifi'], confirm=True)['ok'])
        r = fx.run(self.exe, 'review', ids=['chanai'])
        self.assertTrue(r['ok'], r['blockers'])
        self.assertTrue(fx.run(self.exe, 'apply', ids=['chanai'], confirm=True)['ok'])
        self.assertEqual(fx.packages()['easywrt-addon-chanai'], '1.1.0-r19')

        # cloud requires storage and blocks storage removal while installed.
        r = fx.run(self.exe, 'review', ids=['cloud'])
        self.assertFalse(r['ok'])
        self.assertTrue(any('Missing dependency: easywrt-addon-storage' in b for b in r['blockers']))
        self.assertTrue(fx.run(self.exe, 'apply', ids=['storage'], confirm=True)['ok'])
        self.assertTrue(fx.run(self.exe, 'apply', ids=['cloud'], confirm=True)['ok'])
        r = fx.run(self.exe, 'review', ids=['storage'], operation='remove')
        self.assertFalse(r['ok'])
        self.assertTrue(any('Cloud History depends on Log Storage' in b for b in r['blockers']),
                        r['blockers'])
        a = fx.run(self.exe, 'apply', ids=['storage'], operation='remove', confirm=True)
        self.assertFalse(a['ok'])
        self.assertIn('easywrt-addon-storage', fx.packages())
        # Removing cloud first is allowed; storage removal then succeeds.
        self.assertTrue(fx.run(self.exe, 'apply', ids=['cloud'], operation='remove', confirm=True)['ok'])
        self.assertTrue(fx.run(self.exe, 'apply', ids=['storage'], operation='remove', confirm=True)['ok'])

        # Signed artifact gates apply to new module packages.
        fx2 = self.new_fixture(self.base_packages(), catalog_ids=('traffic',))
        artifact = fx2.addons_dir / 'easywrt-addon-traffic-1.1.0-r19.apk'
        data = bytearray(artifact.read_bytes())
        data[-1] ^= 1
        artifact.write_bytes(bytes(data))
        r = fx2.run(self.exe, 'review', ids=['traffic'])
        self.assertFalse(r['ok'])
        self.assertTrue(any('does not match the signed catalog' in b for b in r['blockers']))
        a = fx2.run(self.exe, 'apply', ids=['traffic'], confirm=True)
        self.assertFalse(a['ok'])
        self.assert_fx_clean(fx2)
        doc = fx2.build_catalog(packages=('traffic',))
        doc['packages']['traffic']['package'] = 'easywrt-addon-evil'
        fx2.write_catalog(doc)
        r = fx2.run(self.exe, 'review', ids=['traffic'])
        self.assertFalse(r['ok'])
        self.assertTrue(any('catalog is invalid' in b for b in r['blockers']))

    def test_parental_removal_requires_successful_stop_before_package_manager(self):
        fx = self.new_fixture(self.base_packages(), catalog_ids=tuple(ADDON_PACKAGES))
        self.assertTrue(fx.run(self.exe, 'apply', ids=['parental'], confirm=True)['ok'])
        init = fx.usr_libexec / 'easywrt-parental'
        init.write_text('#!/bin/sh\nexit 1\n')
        init.chmod(0o755)
        args = {'operation': 'remove', 'ids': ['parental'], 'confirm': True}
        before = fx.mutation_calls()
        failed = fx.run(self.exe, 'apply', **args)
        self.assertFalse(failed['ok'])
        self.assertIn('Could not stop parental controls', failed['reason'])
        self.assertEqual(fx.mutation_calls(), before)
        service = fx.etc / 'init.d/easywrt-parental'
        service.write_text('#!/bin/sh\nexit 0\n')
        service.chmod(0o755)
        log = fx.etc / 'parental.log'
        init.write_text(f'#!/bin/sh\necho "$1" >> "{log}"\n')
        fx.control.write_text(json.dumps({'mutation': 'fail'}))
        self.assertEqual(fx.run(self.exe, 'apply', **args)['error'], 'package_manager_failed')
        self.assertEqual(log.read_text().splitlines(), ['stop', 'start'])
        init.write_text('#!/bin/sh\n[ "$1" = stop ]\n')
        self.assertEqual(fx.run(self.exe, 'apply', **args)['error'], 'partial')
        fx.control.write_text(json.dumps({'output': 'EasyWRT: AdGuard Home could not be reached. Delete'}))
        removed = fx.run(self.exe, 'apply', **args)
        self.assertTrue(removed['ok'], removed)
        self.assertIn('easywrt-parental:*', ' '.join(removed['warnings']))
        self.assertNotIn('easywrt-addon-parental', fx.packages())

    def test_failed_parental_removal_restores_active_pause_state(self):
        fx = self.new_fixture(self.base_packages(), catalog_ids=tuple(ADDON_PACKAGES))
        self.assertTrue(fx.run(self.exe, 'apply', ids=['parental'], confirm=True)['ok'])
        service = fx.etc / 'init.d/easywrt-parental'
        service.write_text('#!/bin/sh\nexit 0\n')
        service.chmod(0o755)
        runtime = fx.tmpdir / 'easywrt-parental'
        runtime.mkdir(mode=0o700)
        runtime.chmod(0o700)
        state = runtime / 'state.json'
        payload = '{"schema":1,"pauses":{"kids":4102444800},"allows":{}}\n'
        state.write_text(payload)
        state.chmod(0o600)
        log = fx.etc / 'parental-start-state.json'
        init = fx.usr_libexec / 'easywrt-parental'
        init.write_text('#!/bin/sh\n'
                        'case "$1" in\n'
                        f'    stop) rm -f {state} ;;\n'
                        f'    start) cp {state} {log} ;;\n'
                        'esac\n')
        init.chmod(0o755)
        fx.control.write_text(json.dumps({'mutation': 'fail'}))
        args = {'operation': 'remove', 'ids': ['parental'], 'confirm': True}
        failed = fx.run(self.exe, 'apply', **args)
        self.assertEqual(failed['error'], 'package_manager_failed')
        self.assertEqual(log.read_text(), payload)
        self.assertEqual(state.read_text(), payload)
        self.assertEqual(state.stat().st_mode & 0o777, 0o600)
        fx.control.unlink()
        self.assertTrue(fx.run(self.exe, 'apply', **args)['ok'])
        self.assertFalse(state.exists())

    def test_opkg_repair_restores_parental_service_and_pause_state(self):
        fx = self.new_fixture(self.base_packages(), catalog_ids=tuple(ADDON_PACKAGES), manager='opkg')
        self.assertTrue(fx.run(self.exe, 'apply', ids=['parental'], confirm=True)['ok'])
        service = fx.etc / 'init.d/easywrt-parental'
        service.write_text('#!/bin/sh\nexit 0\n')
        service.chmod(0o755)
        runtime = fx.tmpdir / 'easywrt-parental'
        runtime.mkdir(mode=0o700)
        runtime.chmod(0o700)
        state = runtime / 'state.json'
        payload = '{"schema":1,"pauses":{"kids":4102444800},"allows":{}}\n'
        state.write_text(payload)
        state.chmod(0o600)
        log = fx.etc / 'parental-repair-state.json'
        init = fx.usr_libexec / 'easywrt-parental'
        init.write_text('#!/bin/sh\n'
                        'case "$1" in\n'
                        f'    start) cp {state} {log} ;;\n'
                        'esac\n')
        init.chmod(0o755)
        missing = fx.www / 'view/cortex/set/parental.js'
        missing.unlink()
        fx.control.write_text(json.dumps({
            'skip_files': [str(service), str(init)],
            'delete_files': [str(state)],
        }))
        review = fx.run(self.exe, 'review', ids=['parental'], operation='repair')
        self.assertTrue(review['ok'], review['blockers'])
        applied = fx.run(self.exe, 'apply', ids=['parental'], operation='repair', confirm=True)
        self.assertTrue(applied['ok'], applied)
        self.assertEqual(applied['operation'], 'repair')
        self.assertTrue(missing.exists())
        self.assertEqual(log.read_text(), payload)
        self.assertEqual(state.read_text(), payload)
        self.assertEqual(state.stat().st_mode & 0o777, 0o600)

    def test_sqm_removal_uses_sqm_mutation_lock(self):
        import fcntl
        fx = self.new_fixture(self.base_packages(), catalog_ids=('sqm',))
        fx.install_addon('sqm')
        fd = os.open(fx.config, os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            args = {'operation': 'remove', 'ids': ['sqm'], 'confirm': True}
            failed = fx.run(self.exe, 'apply', **args)
            self.assertFalse(failed['ok'])
            self.assertEqual(failed['error'], 'busy')
            self.assertIn('easywrt-addon-sqm', fx.packages())
        finally:
            os.close(fd)
        removed = fx.run(self.exe, 'apply', operation='remove', ids=['sqm'], confirm=True)
        self.assertTrue(removed['ok'], removed)
        self.assertNotIn('easywrt-addon-sqm', fx.packages())

    def test_new_module_install_remove_and_retained_config(self):
        simple = ('traffic', 'latency', 'clientid', 'dns-activity', 'history', 'analytics', 'sqm', 'vpn', 'multiwan', 'notify', 'admins')
        fx = self.new_fixture(self.base_packages(), catalog_ids=tuple(ADDON_PACKAGES))
        for addon in simple:
            with self.subTest(addon=addon):
                pkg = ADDON_PACKAGES[addon]
                r = fx.run(self.exe, 'review', ids=[addon])
                self.assertTrue(r['ok'], r['blockers'])
                self.assertTrue(r['can_apply'])
                a = fx.run(self.exe, 'apply', ids=[addon], confirm=True)
                self.assertTrue(a['ok'], a)
                self.assertEqual(fx.packages()[pkg], '1.1.0-r19')
                for path in fx.addon_files[addon]:
                    self.assertTrue(path.exists(), path)
                inv = fx.run(self.exe, 'inventory')
                item = {p['id']: p for p in inv['packages']}[addon]
                self.assertTrue(item['installed'])
                self.assertEqual(item['health'], 'ok')
                self.assertTrue(item['can_remove'])
                self.assertEqual(item['action'], 'open')
                r = fx.run(self.exe, 'review', ids=[addon], operation='remove')
                self.assertTrue(r['ok'], r['blockers'])
                a = fx.run(self.exe, 'apply', ids=[addon], operation='remove', confirm=True)
                self.assertTrue(a['ok'], a)
                self.assertNotIn(pkg, fx.packages())
                for path in fx.addon_files[addon]:
                    self.assertFalse(path.exists(), path)
                # Retained configuration alone after removal is not broken.
                if addon in ('latency',):
                    cfg = fx.config / 'cortex-latency'
                    cfg.write_text("config latency 'main'\n")
                    inv = fx.run(self.exe, 'inventory')
                    item = {p['id']: p for p in inv['packages']}[addon]
                    self.assertFalse(item['installed'])
                    self.assertNotEqual(item['state'], 'broken')
                    self.assertFalse(item['can_remove'])
                    cfg.unlink()

        # chanai with wifi and cloud with storage, including retained config.
        self.assertTrue(fx.run(self.exe, 'apply', ids=['wifi'], confirm=True)['ok'])
        for addon in ('chanai', 'storage', 'cloud'):
            with self.subTest(addon=addon):
                a = fx.run(self.exe, 'apply', ids=[addon], confirm=True)
                self.assertTrue(a['ok'], a)
                for path in fx.addon_files[addon]:
                    self.assertTrue(path.exists(), path)
        # Remove in reverse dependency order.
        for addon in ('cloud', 'chanai', 'storage'):
            a = fx.run(self.exe, 'apply', ids=[addon], operation='remove', confirm=True)
            self.assertTrue(a['ok'], a)
        cfg = fx.config / 'cortex-chanai'
        cfg.write_text("config chanai 'main'\n")
        inv = fx.run(self.exe, 'inventory')
        item = {p['id']: p for p in inv['packages']}['chanai']
        self.assertFalse(item['installed'])
        self.assertNotEqual(item['state'], 'broken')
        cfg.unlink()

    def test_new_module_repair_and_update_keep_user_data(self):
        fx = self.new_fixture({'luci-theme-easywrt': '1.1.0-r19',
                               'easywrt-addon-latency': '1.1.0-r18'},
                              catalog_ids=('latency',))
        fx.install_integration('latency')
        cfg = fx.config / 'cortex-latency'
        cfg.write_text("config latency 'main'\n\toption enabled '1'\n")
        before = cfg.read_bytes()
        inv = fx.run(self.exe, 'inventory')
        item = {p['id']: p for p in inv['packages']}['latency']
        self.assertTrue(item['update_available'])
        self.assertEqual(item['action'], 'update')
        r = fx.run(self.exe, 'review', ids=['latency'], operation='update')
        self.assertTrue(r['ok'], r['blockers'])
        a = fx.run(self.exe, 'apply', ids=['latency'], operation='update', confirm=True)
        self.assertTrue(a['ok'], a)
        self.assertEqual(fx.packages()['easywrt-addon-latency'], '1.1.0-r19')
        self.assertEqual(cfg.read_bytes(), before)

        # Missing integration files can be repaired through the signed catalog.
        fx.addon_files['latency'][-1].unlink()
        inv = fx.run(self.exe, 'inventory')
        item = {p['id']: p for p in inv['packages']}['latency']
        self.assertEqual(item['state'], 'broken')
        self.assertEqual(item['health'], 'broken')
        r = fx.run(self.exe, 'review', ids=['latency'])
        self.assertFalse(r['ok'])
        r = fx.run(self.exe, 'review', ids=['latency'], operation='repair')
        self.assertTrue(r['ok'], r['blockers'])
        self.assertEqual(r['items'][0]['action'], 'repair')
        a = fx.run(self.exe, 'apply', ids=['latency'], operation='repair', confirm=True)
        self.assertTrue(a['ok'], a)
        self.assertEqual(a['operation'], 'repair')
        for path in fx.addon_files['latency']:
            self.assertTrue(path.exists(), path)
        self.assertEqual(cfg.read_bytes(), before)
        inv = fx.run(self.exe, 'inventory')
        item = {p['id']: p for p in inv['packages']}['latency']
        self.assertEqual(item['health'], 'ok')
        r = fx.run(self.exe, 'review', ids=['latency'], operation='repair')
        self.assertFalse(r['ok'])
        self.assertTrue(any('does not need repair' in b for b in r['blockers']))

        # Repair also works when files remain but the package record is gone.
        fx2 = self.new_fixture(self.base_packages(), catalog_ids=('traffic',))
        fx2.install_integration('traffic')
        inv = fx2.run(self.exe, 'inventory')
        item = {p['id']: p for p in inv['packages']}['traffic']
        self.assertEqual(item['state'], 'broken')
        r = fx2.run(self.exe, 'review', ids=['traffic'], operation='repair')
        self.assertTrue(r['ok'], r['blockers'])
        a = fx2.run(self.exe, 'apply', ids=['traffic'], operation='repair', confirm=True)
        self.assertTrue(a['ok'], a)
        self.assertEqual(fx2.packages()['easywrt-addon-traffic'], '1.1.0-r19')

    def test_repair_uses_manager_reinstall_and_restores_missing_files(self):
        for manager in ('apk', 'opkg'):
            with self.subTest(manager=manager):
                fx = self.new_fixture(
                    {'luci-theme-easywrt': '1.1.0-r19',
                     'easywrt-addon-latency': '1.1.0-r19'},
                    catalog_ids=('latency',), manager=manager)
                fx.install_integration('latency')
                cfg = fx.config / 'cortex-latency'
                cfg.write_text("config latency 'main'\n\toption enabled '1'\n")
                before = cfg.read_bytes()
                missing = fx.addon_files['latency'][-1]
                missing.unlink()
                inv = fx.run(self.exe, 'inventory')
                item = {p['id']: p for p in inv['packages']}['latency']
                self.assertEqual(item['state'], 'broken')
                review = fx.run(self.exe, 'review', ids=['latency'], operation='repair')
                self.assertTrue(review['ok'], review['blockers'])
                self.assertEqual(review['items'][0]['action'], 'repair')
                applied = fx.run(self.exe, 'apply', ids=['latency'],
                                 operation='repair', confirm=True)
                self.assertTrue(applied['ok'], applied)
                self.assertEqual(applied['operation'], 'repair')
                self.assertTrue(missing.exists(), missing)
                self.assertEqual(cfg.read_bytes(), before)
                calls = fx.mutation_calls()
                self.assertEqual(len(calls), 1, calls)
                self.assertIn('--force-reinstall', calls[0])
                if manager == 'apk':
                    self.assertIn('--no-network', calls[0])
                    self.assertIn('--repositories-file /dev/null', calls[0])
                    self.assertIn('--force-non-repository', calls[0])
                    self.assertIn('--allow-untrusted', calls[0])
                    self.assertIn('easywrt-addon-latency-1.1.0-r19.apk', calls[0])
                    self.assertNotIn('mkndx', calls[0])
                    self.assertNotIn('upgrade', calls[0])
                    self.assertNotIn('fix', calls[0])
                else:
                    self.assertIn('--force-reinstall install', calls[0])
                    self.assertIn('easywrt-addon-latency_1.1.0-r19_all.ipk', calls[0])

    def test_lifecycle_runtime_files_are_tracked_for_repair(self):
        cases = (
            ('adguard', 'adguard_lifecycle.uc'),
            ('adguard', 'dns_lifecycle.uc'),
            ('usteer', 'usteer_lifecycle.uc'),
        )
        for addon, name in cases:
            with self.subTest(addon=addon, file=name):
                fx = self.new_fixture(self.base_packages(addon), catalog_ids=(addon,))
                fx.install_addon(addon)
                path = fx.usr_share / 'ucode/cortex' / name
                path.unlink()
                inv = fx.run(self.exe, 'inventory')
                item = {p['id']: p for p in inv['packages']}[addon]
                self.assertEqual(item['state'], 'broken')
                review = fx.run(self.exe, 'review', ids=[addon], operation='repair')
                self.assertTrue(review['ok'], review['blockers'])
                self.assertEqual(review['items'][0]['action'], 'repair')
                applied = fx.run(self.exe, 'apply', ids=[addon],
                                 operation='repair', confirm=True)
                self.assertTrue(applied['ok'], applied)
                self.assertTrue(path.exists(), path)

    def test_new_module_preflight_gates_never_mutate(self):
        cases = [
            ('offline', lambda fx: fx.offline.write_text('offline\n'), 'offline'),
            ('read-only', lambda fx: fx.config.chmod(0o555), 'not writable'),
            ('update job', lambda fx: fx.update_job.write_text(json.dumps({'id': 'u1', 'done': False})),
             'update is in progress'),
            ('apk lock', lambda fx: fx.hold_apk_lock(), 'package manager is busy'),
            ('low space', lambda fx: fx.df_tool(storage=0, tmp=100000), 'Not enough free space'),
        ]
        for name, setup, expected in cases:
            with self.subTest(case=name):
                fx = self.new_fixture(self.base_packages(), catalog_ids=('traffic',))
                setup(fx)
                r = fx.run(self.exe, 'review', ids=['traffic'])
                self.assertFalse(r['ok'], r)
                self.assertFalse(r['can_apply'])
                self.assertTrue(any(expected in b for b in r['blockers']), (expected, r['blockers']))
                a = fx.run(self.exe, 'apply', ids=['traffic'], confirm=True)
                self.assertFalse(a['ok'])
                self.assertEqual(fx.mutation_calls(), [])
                self.assertFalse(fx.lock_dir.exists())
                if name == 'read-only':
                    fx.config.chmod(0o755)



    def test_addon_install_bundles_required_and_selected_optional_packages(self):
        pkgs = self.base_packages()
        pkgs.pop('sqm-scripts')
        fx = self.new_fixture(pkgs, catalog_ids=('sqm', 'clientid'))
        r = fx.run(self.exe, 'review', ids=['sqm'])
        self.assertTrue(r['ok'], r)
        self.assertEqual([p['name'] for p in r['packages']], ['sqm-scripts'])
        self.assertTrue(all(p['size_kb'] == 512 for p in r['packages']), (r['packages'], fx.calls.read_text()))
        self.assertEqual(r['optional'], [])
        r = fx.run(self.exe, 'review', ids=['clientid', 'sqm'])
        self.assertEqual([p['name'] for p in r['packages']], ['sqm-scripts'])
        a = fx.run(self.exe, 'apply', ids=['sqm'], confirm=True)
        self.assertTrue(a['ok'], a)
        packages = fx.packages()
        self.assertIn('sqm-scripts', packages)
        self.assertIn('easywrt-addon-sqm', packages)
        calls = fx.mutation_calls()
        self.assertLess(calls.index('add sqm-scripts'), next(i for i, c in enumerate(calls) if 'easywrt-addon-sqm' in c))

        # A dry-run that would upgrade existing packages stops the install.
        pkgs = self.base_packages()
        pkgs.pop('sqm-scripts')
        fx2 = self.new_fixture(pkgs, catalog_ids=('sqm',))
        fx2.control.write_text(json.dumps({'simulate_output': '(1/2) Upgrading libc (1.0 -> 2.0)'}))
        a = fx2.run(self.exe, 'apply', ids=['sqm'], confirm=True)
        self.assertFalse(a['ok'])
        self.assertIn('would also change packages', a['reason'])
        self.assertEqual(fx2.mutation_calls(), [])

        # Optional packages stay unticked unless the caller selects them.
        fx3 = self.new_fixture(self.base_packages(), catalog_ids=('clientid',))
        r = fx3.run(self.exe, 'review', ids=['clientid'])
        self.assertTrue(r['ok'], r)
        self.assertEqual(r['packages'], [])
        self.assertEqual([(o['name'], o['label'], o['selected']) for o in r['optional']], [('etherwake', 'Wake-on-LAN', False)])
        a = fx3.run(self.exe, 'apply', ids=['clientid'], confirm=True)
        self.assertTrue(a['ok'], a)
        self.assertNotIn('etherwake', fx3.packages())

        fx4 = self.new_fixture(self.base_packages(), catalog_ids=('clientid',))
        a = fx4.run(self.exe, 'apply', ids=['clientid'], confirm=True, optional=['etherwake'])
        self.assertTrue(a['ok'], a)
        self.assertIn('etherwake', fx4.packages())

class FeatureFixture(Fixture):
    # Add-on fixture with local feeds and a controllable rpcd init script.

    def __init__(self, tmp):
        super().__init__(tmp)
        self.feed_apk = self.etc / 'apk/repositories'
        self.feed_apk.parent.mkdir(parents=True, exist_ok=True)
        self.feed_apk.write_text('https://downloads.openwrt.org/releases/25.12.6/packages/x86_64/base\n')
        self.feed_opkg = self.etc / 'opkg/distfeeds.conf'
        self.feed_opkg.parent.mkdir(parents=True, exist_ok=True)
        self.feed_opkg.write_text('src/gz base https://downloads.openwrt.org/releases/24.10.5/packages/x86_64/base\n')
        self.rpcd_init = self.etc / 'init.d/rpcd'
        self.rpcd_init.parent.mkdir(parents=True, exist_ok=True)
        self.rpcd_log = tmp / 'rpcd.log'
        self.rpcd_fail = tmp / 'rpcd-fail'
        self.rpcd_init.write_text(
            '#!/bin/sh\n'
            f'echo "$1" >> {self.rpcd_log}\n'
            f'[ -f {self.rpcd_fail} ] && exit 1\n'
            'exit 0\n')
        self.rpcd_init.chmod(0o700)

    def _write_manager(self, path, kind):
        if kind != 'apk':
            return super()._write_manager(path, kind)
        body = f'''#!{sys.executable}
import json, sys
from pathlib import Path
STATE = Path({str(self.state)!r})
CALLS = Path({str(self.calls)!r})
MUTATED = Path({str(self.mutated)!r})
args = sys.argv[1:]
with CALLS.open('a') as f: f.write(' '.join(args) + '\\n')
state = json.loads(STATE.read_text()) if STATE.exists() else {{}}
if args[:1] == ['update']:
    sys.exit(0)
if args[:1] == ['info'] and len(args) > 1 and args[1] == '-s':
    print('installed size:')
    print('256 KiB')
    sys.exit(0)
if args[:1] == ['info']:
    pkg = args[2]
    if pkg not in state: sys.exit(1)
    print(pkg if args[1] == '-e' else pkg + '-' + state[pkg])
    sys.exit(0)
if args[:1] == ['--simulate']:
    sys.exit(0)
if args[:1] == ['add']:
    with MUTATED.open('a') as f: f.write(' '.join(args) + '\\n')
    for pkg in args[1:]:
        state[pkg] = state.get(pkg, '1.0.0-r1')
    STATE.write_text(json.dumps(state))
    sys.exit(0)
sys.exit(2)
'''
        path.write_text(body)
        path.chmod(0o700)

    def source(self, driver=None):
        src = super().source(driver)
        q = lambda p: "'" + str(p) + "'"
        for old, new in [
            ("'/etc/apk/repositories'", q(self.feed_apk)),
            ("'/etc/opkg/distfeeds.conf'", q(self.feed_opkg)),
            ("'/etc/init.d/rpcd'", q(self.rpcd_init)),
        ]:
            src = src.replace(old, new)
        return src


@unittest.skipUnless(BINS, 'requires local ucode builds with fs.so')
class FeatureReloadRetryTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)
        self.fx = FeatureFixture(self.tmp)
        self.exe = BINS[-1]
        self.fx.df_tool()

    def tearDown(self):
        self.fx.close()
        for p in (self.fx.config, self.fx.lock_parent, self.fx.addons_dir, self.fx.etc / 'init.d'):
            try:
                p.chmod(0o755)
            except OSError:
                pass
        self.folder.cleanup()

    def apply_feature(self, feature, timeout=10):
        self.fx.write_script(self.exe)
        res = self.fx.invoke(self.exe, 'feature_apply', {'feature': feature, 'confirm': True})
        if res.get('accepted') is not True:
            return res
        job_id = res['job']['id']
        deadline = time.monotonic() + timeout
        while True:
            status = self.fx.invoke(self.exe, 'job_status', {'id': job_id}, timeout=5)
            if status.get('done'):
                return status
            if time.monotonic() >= deadline:
                self.fail(f'feature job {job_id} did not finish: {status}')
            time.sleep(0.02)

    def assert_reload_only_retry(self, feature, after_failure):
        failed = self.apply_feature(feature)
        self.assertFalse(failed['ok'], failed)
        self.assertEqual(failed['error'], 'reload_failed')
        self.assertEqual(self.fx.mutation_calls(), ['add nlbwmon luci-app-nlbwmon'])
        self.assertIn('nlbwmon', self.fx.packages())
        self.assertFalse(self.fx.lock_dir.exists())
        self.assertTrue(list(self.fx.jobs_dir.glob('feature-reload-*')))
        after_failure()

        review = self.fx.run(self.exe, 'feature_review', feature=feature)
        self.assertTrue(review['ok'], review)
        self.assertTrue(review['can_apply'], review)
        self.assertEqual(review['missing'], [])

        retried = self.apply_feature(feature)
        self.assertTrue(retried['ok'], retried)
        self.assertTrue(retried['result']['applied'])
        self.assertTrue(retried['result']['reloaded'])
        self.assertEqual(self.fx.mutation_calls(), ['add nlbwmon luci-app-nlbwmon'])
        self.assertEqual(
            [line for line in self.fx.calls.read_text().splitlines() if line == 'update'],
            ['update'])
        self.assertFalse(self.fx.lock_dir.exists())
        self.assertFalse(list(self.fx.jobs_dir.glob('feature-reload-*')))

        done = self.apply_feature(feature)
        self.assertFalse(done['ok'])
        self.assertEqual(done['error'], 'no_change')
        self.assertEqual(self.fx.mutation_calls(), ['add nlbwmon luci-app-nlbwmon'])

    def test_reload_failure_allows_reload_only_retry(self):
        self.fx.rpcd_fail.write_text('fail\n')
        self.fx.write_script(self.exe)
        self.assert_reload_only_retry('activity', lambda: self.fx.rpcd_fail.unlink())
        self.assertEqual(self.fx.rpcd_log.read_text().splitlines(), ['reload', 'reload'])

    def test_cache_cleanup_failure_allows_reload_only_retry(self):
        blocker = self.fx.tmpdir / 'luci-indexcache.1'
        blocker.mkdir()
        self.assert_reload_only_retry('activity', lambda: blocker.rmdir())
        self.assertEqual(self.fx.rpcd_log.read_text().splitlines(), ['reload'])

if __name__ == '__main__':
    unittest.main()
