#!/bin/sh
# Disposable offline OpenWrt guest lifecycle test for split pilot add-ons.
# Never run on a real router. Staged by runtime/lifecycle-smoke.sh as /etc/rc.local.
# Exercises real rpcd/ubus, UCI, usign, package manager, hooks and procd where
# available. Daemon binaries are not present in the minimal guest; service
# states use clearly labelled fixture configs and procd-managed stub processes.
exec >/dev/console 2>&1
trap 'echo EASYWRT_FAIL EASYWRT_LIFECYCLE_FAIL' EXIT
set -u

echo EASYWRT_LIFECYCLE_START
pass_count=0
fail_count=0
skip_count=0
blocker_count=0

pass() { pass_count=$((pass_count + 1)); echo "LIFECYCLE_PASS $*"; }
fail() { fail_count=$((fail_count + 1)); echo "LIFECYCLE_FAIL $*"; }
skip() { skip_count=$((skip_count + 1)); echo "LIFECYCLE_SKIP $*"; }
blocker() { blocker_count=$((blocker_count + 1)); echo "LIFECYCLE_BLOCKER $*"; }
info() { echo "LIFECYCLE_INFO $*"; }
scenario() { echo "LIFECYCLE_SCENARIO $* t=$(date +%s)"; }

pm=$(cat /lifecycle-pm 2>/dev/null || echo unknown)
version=$(cat /lifecycle-version 2>/dev/null || echo unknown)
info "package_manager=$pm guest_version=$version"
[ -n "$version" ] && [ "$version" != unknown ] || { echo "missing lifecycle version"; exit 1; }

scenario environment
echo "LIFECYCLE_TOOL uname=$(uname -a)"
echo "LIFECYCLE_TOOL openwrt=$(grep -E '^(DISTRIB_DESCRIPTION|DISTRIB_RELEASE|DISTRIB_TARGET)=' /etc/openwrt_release 2>/dev/null | tr '\n' ' ')"
echo "LIFECYCLE_TOOL shell=$0 ash=$([ -x /bin/ash ] && /bin/ash -c 'echo ok' 2>/dev/null || echo missing)"
bbver=$(grep -o 'BusyBox v[0-9][0-9.]*' /bin/busybox 2>/dev/null | head -1 || true)
echo "LIFECYCLE_TOOL busybox_version=${bbver:-unavailable}"
for tool in uci ubus ucode usign rpcd apk opkg jsonfilter sha256sum; do
    if command -v "$tool" >/dev/null 2>&1; then
        echo "LIFECYCLE_TOOL $tool=$(command -v "$tool")"
    else
        echo "LIFECYCLE_TOOL $tool=MISSING"
    fi
done
if command -v apk >/dev/null 2>&1; then
    echo "LIFECYCLE_TOOL apk_version=$(apk --version 2>&1 | head -1)"
fi
if command -v opkg >/dev/null 2>&1; then
    echo "LIFECYCLE_TOOL opkg_version=$(opkg --version 2>&1 | head -1)"
fi
if command -v ucode >/dev/null 2>&1; then
    echo "LIFECYCLE_TOOL ucode_check=$(ucode -e 'print("ok")' 2>&1)"
fi
if command -v ubus >/dev/null 2>&1 && ubus list >/tmp/ubus-list 2>/dev/null; then
    echo "LIFECYCLE_TOOL ubus_objects=$(wc -l < /tmp/ubus-list | tr -d ' ')"
    echo "LIFECYCLE_TOOL rpcd_running=$(ps w 2>/dev/null | grep -q '[r]pcd' && echo yes || echo no)"
    echo "LIFECYCLE_TOOL session_object=$(grep -qx session /tmp/ubus-list && echo yes || echo no)"
else
    echo "LIFECYCLE_TOOL ubus=MISSING_OR_UNAVAILABLE"
fi
if command -v uci >/dev/null 2>&1; then
    echo "LIFECYCLE_TOOL uci_read=$(uci -q get luci.main.mediaurlbase 2>/dev/null || echo none)"
fi
# Real-service dependencies are not in the minimal cached guest images. Record
# them explicitly so fixture/procd-stub coverage is never reported as real-daemon coverage.
socket_module_present=0
if [ -f /usr/lib/ucode/socket.so ]; then
    socket_module_present=1
    echo "LIFECYCLE_TOOL ucode_socket=present"
else
    echo "LIFECYCLE_TOOL ucode_socket=absent"
    blocker "[environment] ucode socket.so is absent; protection dependency-missing branch is tested and present-module/auth branch cannot run in this minimal guest"
fi
for dep_tool in curl python3 stat nlbwmon collectd rrdtool; do
    if command -v "$dep_tool" >/dev/null 2>&1; then
        echo "LIFECYCLE_TOOL dependency_bin $dep_tool=present"
    else
        echo "LIFECYCLE_TOOL dependency_bin $dep_tool=absent"
    fi
done
for dep_file in /usr/libexec/nlbwmon-action /etc/config/luci_statistics /usr/lib/ucode/socket.so /usr/lib/ucode/uloop.so /usr/lib/ucode/rtnl.so /usr/lib/ucode/digest.so /usr/lib/ucode/nl80211.so; do
    if [ -e "$dep_file" ]; then
        echo "LIFECYCLE_TOOL dependency_file $dep_file=present"
    else
        echo "LIFECYCLE_TOOL dependency_file $dep_file=absent"
    fi
done
for realbin in /usr/bin/AdGuardHome /usr/sbin/usteer; do
    if [ -x "$realbin" ]; then
        echo "LIFECYCLE_TOOL real_daemon $realbin=present"
    else
        echo "LIFECYCLE_TOOL real_daemon $realbin=absent"
    fi
done
if [ ! -x /usr/bin/AdGuardHome ]; then
    blocker "[environment] real AdGuard Home daemon binary is absent; AdGuard service states use fixture config and procd stub, not the real daemon"
fi
if [ ! -x /usr/sbin/usteer ]; then
    blocker "[environment] real uSteer daemon binary is absent; uSteer service states use fixture config and procd stub, not the real daemon"
fi

# Tiny JSON query helper for real guest ucode.
cat > /tmp/jget.uc <<'UCODE'
'use strict';
import { readfile } from 'fs';
let data = null;
try { data = json(readfile(ARGV[0]) ?? ''); } catch (e) { exit(1); }
let cur = data;
for (let i = 1; i < length(ARGV); i++) {
    let key = ARGV[i];
    if (cur == null) exit(1);
    if (type(cur) == 'array' && key == '*') {
        for (let item in cur) print('' + item + '\n');
        exit(0);
    }
    if (type(cur) == 'array' && substr(key, 0, 3) == 'id=') {
        let want = substr(key, 3), found = null;
        for (let item in cur) if (type(item) == 'object' && item.id == want) { found = item; break; }
        cur = found;
    } else if (type(cur) == 'object') {
        cur = cur[key];
    } else {
        exit(1);
    }
}
if (cur == null) exit(1);
if (type(cur) == 'object' || type(cur) == 'array') print(sprintf('%J', cur));
else print('' + cur);
UCODE
jget() { ucode /tmp/jget.uc "$@" 2>/dev/null; }

# Package manager wrappers.
artifact() {
    if [ "$pm" = apk ]; then
        echo "/artifacts/$1-$version.apk"
    else
        echo "/artifacts/$1_${version}_all.ipk"
    fi
}
pkg_installed() {
    if [ "$pm" = apk ]; then
        apk info -e "$1=$2" >/dev/null 2>&1
    else
        opkg status "$1" 2>/dev/null | grep -Fx "Version: $2" >/dev/null
    fi
}
pkg_installed_any() {
    if [ "$pm" = apk ]; then
        apk info -e "$1" >/dev/null 2>&1
    else
        opkg status "$1" 2>/dev/null | grep -q '^Status:.* installed'
    fi
}
native_install() {
    if [ "$pm" = apk ]; then
        apk --no-network add --force-non-repository --allow-untrusted "$@" >/tmp/pkg.log 2>&1
    else
        opkg install "$@" >/tmp/pkg.log 2>&1
    fi
}
native_remove() {
    if [ "$pm" = apk ]; then
        apk --no-network del "$@" >/tmp/pkg.log 2>&1
    else
        opkg remove "$@" >/tmp/pkg.log 2>&1
    fi
}
install_native_pkg() { native_install "$(artifact "$1")"; }
remove_native_pkg() { native_remove "$1"; }

files_all_present() { for f in "$@"; do [ -f "$f" ] || return 1; done; return 0; }
files_all_absent() { for f in "$@"; do [ -e "$f" ] && return 1; done; return 0; }
check_present() {
    desc=$1; shift
    if files_all_present "$@"; then pass "$desc"; else
        missing=""
        for f in "$@"; do [ -e "$f" ] || missing="$missing $f"; done
        fail "$desc missing:$missing"
    fi
}
check_absent() {
    desc=$1; shift
    if files_all_absent "$@"; then pass "$desc"; else
        extra=""
        for f in "$@"; do [ -e "$f" ] && extra="$extra $f"; done
        fail "$desc present:$extra"
    fi
}
sha_file() { sha256sum "$1" 2>/dev/null | awk '{print $1}'; }

SPEEDTEST_FILES="/etc/config/cortex-speedtest /etc/init.d/cortex-speedtest /usr/sbin/cortex-speedtest /usr/share/rpcd/acl.d/cortex-speedtest.json /usr/share/rpcd/ucode/cortex-speedtest.uc /usr/share/ucode/cortex/speedtest.uc /www/luci-static/resources/cortex/speedtest.js"
SPEEDTEST_REMOVE_FILES="/etc/init.d/cortex-speedtest /usr/sbin/cortex-speedtest /usr/share/rpcd/acl.d/cortex-speedtest.json /usr/share/rpcd/ucode/cortex-speedtest.uc /usr/share/ucode/cortex/speedtest.uc /www/luci-static/resources/cortex/speedtest.js"
ADGUARD_FILES="/usr/libexec/easywrt-adguard-account /usr/share/luci/menu.d/easywrt-adguard.json /www/luci-static/resources/view/cortex/set/protection.js /usr/share/rpcd/acl.d/easywrt-protection.json /usr/share/rpcd/ucode/easywrt-protection.uc /usr/share/ucode/cortex/blocking.uc"
USTEER_FILES="/usr/share/luci/menu.d/easywrt-usteer.json /usr/share/rpcd/acl.d/easywrt-profiles.json /usr/share/rpcd/ucode/easywrt-usteer.uc /www/luci-static/resources/cortex/profiles.js /www/luci-static/resources/cortex/steering-form.css /www/luci-static/resources/view/cortex/set/profiles.js"

# rpcd/ubus helpers. Real rpcd is used when the object registers; a direct
# ucode fixture fallback is labelled explicitly if rpcd cannot load it.
rpcd_wait() {
    i=0
    while [ "$i" -lt 12 ]; do
        ubus list 2>/dev/null | grep -qx 'easywrt.addons' && return 0
        sleep 1
        i=$((i + 1))
    done
    return 1
}
rpcd_reload() {
    /etc/init.d/rpcd reload >/dev/null 2>&1 || true
    rpcd_wait && return 0
    /etc/init.d/rpcd restart >/dev/null 2>&1 || true
    rpcd_wait
}
rpcd_reload_wait() {
    i=0
    while [ -e /var/run/easywrt/.easywrt-rpcd-reload.worker ] && [ "$i" -lt 12 ]; do
        sleep 1
        i=$((i + 1))
    done
    rpcd_wait >/dev/null 2>&1 || true
}
rpcd_restart() {
    /etc/init.d/rpcd restart >/dev/null 2>&1 || true
    rpcd_wait
}
backend_mode=rpcd
rpc_call() {
    rpcm=$1; rpca=${2:-'{}'}
    rm -f /tmp/rpc.json /tmp/rpc.err
    if [ "$backend_mode" = rpcd ]; then
        if ! ubus -t 5 call easywrt.addons "$rpcm" "$rpca" > /tmp/rpc.json 2>/tmp/rpc.err; then
            [ "$rpcm" = apply ] && return 1
            rpcd_wait >/dev/null 2>&1 || return 1
            ubus -t 5 call easywrt.addons "$rpcm" "$rpca" > /tmp/rpc.json 2>/tmp/rpc.err || return 1
        fi
    else
        ucode -L '/usr/lib/ucode/*.so' /tmp/addons-direct.uc "$rpcm" "$rpca" > /tmp/rpc.json 2>/tmp/rpc.err || return 1
    fi
    if [ "$rpcm" = apply ] && [ "$(jget /tmp/rpc.json ok 2>/dev/null || true)" = true ]; then
        if [ "$backend_mode" = rpcd ]; then rpcd_wait >/dev/null 2>&1 || true; fi
    fi
    return 0
}
prepare_direct_addons() {
    src=/usr/share/rpcd/ucode/easywrt-addons.uc
    [ -f "$src" ] || return 1
    if grep -q "^return { 'easywrt.addons': methods };" "$src"; then
        sed "s#^return { 'easywrt.addons': methods };#print(sprintf('%J', methods[ARGV[0]].call({ args: json(ARGV[1] || '{}') })));#" "$src" > /tmp/addons-direct.uc || return 1
        grep -q 'methods\[ARGV\[0\]\]' /tmp/addons-direct.uc || return 1
        return 0
    fi
    return 1
}
inventory() { rm -f /tmp/inv.json; rpc_call inventory '{}' || return 1; cp /tmp/rpc.json /tmp/inv.json; }
inv_field() { jget /tmp/inv.json packages "id=$1" "$2"; }
rpc_field() { jget /tmp/rpc.json "$1"; }
rpc_blockers() { jget /tmp/rpc.json blockers '*'; }

expect_review_blocked() {
    desc=$1; pattern=$2; args=$3
    if ! rpc_call review "$args"; then
        fail "$desc (rpc failed: $(cat /tmp/rpc.err 2>/dev/null | head -1))"
        return
    fi
    ok=$(rpc_field ok || true)
    can=$(rpc_field can_apply || true)
    blockers=$(rpc_blockers || true)
    reason=$(rpc_field reason || true)
    if [ "$ok" = false ] && [ "$can" = false ] && [ -n "$blockers" ]; then
        if [ -z "$pattern" ] || printf '%s\n%s\n' "$blockers" "$reason" | grep -Eqi "$pattern"; then
            pass "$desc ($reason)"
        else
            fail "$desc wrong blocker: $blockers"
        fi
    else
        fail "$desc (ok=$ok can_apply=$can blockers=$blockers)"
    fi
}
expect_apply_rejected() {
    desc=$1; args=$2; pattern=${3:-}
    if ! rpc_call apply "$args"; then
        fail "$desc (rpc failed)"
        return
    fi
    ok=$(rpc_field ok || true)
    if [ "$ok" = false ]; then
        why="$(rpc_field error || true) $(rpc_field reason || true) $(rpc_blockers || true)"
        if [ -z "$pattern" ] || printf '%s\n' "$why" | grep -Eqi "$pattern"; then
            pass "$desc"
        else
            fail "$desc wrong reason: $why"
        fi
    else
        fail "$desc unexpectedly succeeded"
    fi
}
expect_blocked_review_apply() {
    desc=$1; pattern=$2; review_args=$3; apply_args=$4
    if ! rpc_call review "$review_args"; then
        fail "$desc review (rpc failed: $(head -1 /tmp/rpc.err 2>/dev/null))"
        return
    fi
    ok=$(rpc_field ok || true)
    can=$(rpc_field can_apply || true)
    blockers=$(rpc_blockers || true)
    reason=$(rpc_field reason || true)
    if [ "$ok" = false ] && [ "$can" = false ] && [ -n "$blockers" ] && printf '%s\n%s\n' "$blockers" "$reason" | grep -Eqi "$pattern"; then
        pass "$desc review blocked ($reason)"
        expect_apply_rejected "$desc apply" "$apply_args" "$pattern"
    elif [ "$can" = true ]; then
        fail "$desc review allowed (apply skipped to avoid mutation; reason=$reason)"
    else
        fail "$desc review wrong blocker: $blockers"
    fi
}

# ---------------------------------------------------------------------------
apply_mode=rpcd
addon_pkg() {
    case "$1" in
        speedtest) echo easywrt-addon-speedtest ;;
        adguard) echo easywrt-addon-adguard ;;
        usteer) echo easywrt-addon-usteer ;;
    esac
}
addon_desired_installed() {
    pkg_installed_any "$(addon_pkg "$1")"
}
wait_addon_job() {
    job_id=$(jget /tmp/rpc.json job id 2>/dev/null || true)
    [ -n "$job_id" ] || return 0
    i=0
    while [ "$i" -lt 90 ]; do
        rm -f /tmp/job.json /tmp/job.err
        if [ "$backend_mode" = rpcd ]; then
            ubus -t 5 call easywrt.addons job_status "{\"id\":\"$job_id\"}" > /tmp/job.json 2>/tmp/job.err || return 1
        else
            ucode -L '/usr/lib/ucode/*.so' /tmp/addons-direct.uc job_status "{\"id\":\"$job_id\"}" > /tmp/job.json 2>/tmp/job.err || return 1
        fi
        if [ "$(jget /tmp/job.json done 2>/dev/null || true)" = true ]; then
            cp /tmp/job.json /tmp/rpc.json
            [ "$(jget /tmp/job.json ok 2>/dev/null || true)" = true ]
            return $?
        fi
        sleep 1
        i=$((i + 1))
    done
    return 1
}
apply_addon_op() {
    id=$1; op=$2; confirm=${3:-true}
    args="{\"ids\":[\"$id\"],\"operation\":\"$op\",\"confirm\":$confirm}"
    if [ "$apply_mode" = rpcd ] && [ "$backend_mode" = rpcd ]; then
        rm -f /tmp/rpc.json /tmp/rpc.err
        if ubus -t 5 call easywrt.addons apply "$args" > /tmp/rpc.json 2>/tmp/rpc.err; then
            if [ "$(jget /tmp/rpc.json ok 2>/dev/null || true)" = true ]; then
                wait_addon_job || { rpcd_reload_wait; return 1; }
                rpcd_reload_wait
                return 0
            fi
            rpcd_reload_wait
            return 1
        fi
        fail "[real-rpcd] apply $op $id timed out/failed during hook rpcd reload; switching apply to direct ucode fallback"
        apply_mode=direct
        info "apply transport fallback active: direct ucode backend for remaining apply calls (inventory/review still real rpcd)"
        rpcd_wait >/dev/null 2>&1 || true
        if [ "$op" = install ] && addon_desired_installed "$id"; then
            printf '{"ok":true,"operation":"install","ids":["%s"],"transport":"lost_after_apply"}\n' "$id" > /tmp/rpc.json
            return 0
        fi
        if [ "$op" = remove ] && ! addon_desired_installed "$id"; then
            printf '{"ok":true,"operation":"remove","ids":["%s"],"transport":"lost_after_apply"}\n' "$id" > /tmp/rpc.json
            return 0
        fi
    fi
    if ! prepare_direct_addons; then
        return 1
    fi
    rm -f /tmp/rpc.json /tmp/rpc.err
    ucode -L '/usr/lib/ucode/*.so' /tmp/addons-direct.uc apply "$args" > /tmp/rpc.json 2>/tmp/rpc.err
    rc=$?
    if [ "$rc" -eq 0 ] && [ "$(jget /tmp/rpc.json ok 2>/dev/null || true)" = true ]; then
        wait_addon_job || return 1
        [ "$backend_mode" = rpcd ] && { rpcd_reload_wait; }
        return 0
    fi
    return 1
}

# ---------------------------------------------------------------------------
scenario fresh-core-and-catalog
check_absent "[core] fresh guest has no EasyWRT config" /etc/config/easywrt /www/luci-static/easywrt/cascade.css
if ! install_native_pkg luci-theme-easywrt; then
    fail "[core] fresh core install failed: $(tail -3 /tmp/pkg.log | tr '\n' ' ')"
    exit 1
fi
pass "[core] fresh core package installed"
pkg_installed luci-theme-easywrt "$version" && pass "[core] package DB reports luci-theme-easywrt=$version" || fail "[core] package DB missing core version"
[ "$(uci -q get luci.main.mediaurlbase 2>/dev/null || true)" = /luci-static/easywrt ] && pass "[core] theme mediaurlbase active" || fail "[core] theme mediaurlbase not active"
[ "$(uci -q get easywrt.onboarding.state 2>/dev/null || true)" = pending ] && pass "[core] fresh install recorded onboarding=pending" || fail "[core] fresh install onboarding state is not pending"

if ! install_native_pkg easywrt-pilot-catalog; then
    fail "[catalog] native catalog package install failed: $(tail -3 /tmp/pkg.log | tr '\n' ' ')"
    exit 1
fi
pass "[catalog] pilot catalog package installed"
check_present "[catalog] signed metadata, key, signature and artifacts present" \
    /etc/easywrt/addons-catalog.json /etc/easywrt/addons-catalog.json.sig /etc/easywrt/addons.pub
if usign -V -p /etc/easywrt/addons.pub -m /etc/easywrt/addons-catalog.json -x /etc/easywrt/addons-catalog.json.sig >/tmp/usign.log 2>&1; then
    pass "[catalog] real usign verified catalog signature"
else
    fail "[catalog] usign verification failed: $(cat /tmp/usign.log | head -1)"
fi
SPD_ART=$(artifact easywrt-addon-speedtest)
ADG_ART=$(artifact easywrt-addon-adguard)
UST_ART=$(artifact easywrt-addon-usteer)
SPD_CAT="/etc/easywrt/addons/$(basename "$SPD_ART")"
ADG_CAT="/etc/easywrt/addons/$(basename "$ADG_ART")"
UST_CAT="/etc/easywrt/addons/$(basename "$UST_ART")"
check_present "[catalog] catalog carries speedtest/adguard/usteer artifacts and core recovery" \
    "$SPD_CAT" "$ADG_CAT" "$UST_CAT" "/etc/easywrt/addons/$(basename "$(artifact luci-theme-easywrt)")"

backend_mode=rpcd
backend_ready=0
backend_catalog_ok=0
backend_adguard=0
backend_usteer=0
if rpcd_reload; then
    backend_ready=1
    pass "[real-rpcd] easywrt.addons object registered after core+catalog install"
else

    if prepare_direct_addons; then
        backend_mode=direct
        backend_ready=1
        blocker "[direct-ucode-fallback] rpcd did not register easywrt.addons; using direct ucode backend (no rpcd ACL path)"
        pass "[direct-ucode-fallback] direct easywrt.addons backend prepared"
    else
        blocker "easywrt.addons rpcd object unavailable and direct fallback could not be prepared"
    fi
fi

if [ "$backend_ready" = 1 ]; then
    if inventory; then
        mgr=$(jget /tmp/inv.json capabilities manager || true)
        install_cap=$(jget /tmp/inv.json capabilities install || true)
        reason=$(jget /tmp/inv.json capabilities reason || true)
        if [ "$mgr" = "$pm" ]; then pass "[$backend_mode] inventory reports package manager $pm"; else fail "[$backend_mode] inventory manager=$mgr expected $pm"; fi
        if [ "$install_cap" = true ]; then
            pass "[$backend_mode] inventory install capability available"
        else
            info "inventory install capability unavailable: $reason"
        fi
        spd_avail=$(inv_field speedtest available || true)
        if [ "$spd_avail" = true ]; then
            pass "[$backend_mode] signed catalog accepted; speedtest available"
            rpc_call review '{"ids":["speedtest"]}'
            if [ "$(rpc_field can_apply || true)" = true ]; then
                backend_catalog_ok=1
                pass "[$backend_mode] signed Speed Test review preflight succeeds on real $pm"
            else
                why=$(rpc_field reason || true)
                blocker "[$backend_mode] signed RPC preflight cannot run on real $pm guest: $why"
                if [ "$install_cap" != true ]; then
                    blocker "[$backend_mode] inventory install capability unavailable on real $pm guest: $reason"
                fi
            fi
        else
            blocker "[$backend_mode] backend rejects signed catalog or speedtest artifact: $(inv_field speedtest reason || true)"
        fi
    else
        blocker "[$backend_mode] inventory RPC failed: $(head -1 /tmp/rpc.err 2>/dev/null)"
    fi
fi

# ---------------------------------------------------------------------------
scenario signed-catalog-negative
if [ "$backend_catalog_ok" = 1 ]; then
    # missing catalog
    mv /etc/easywrt/addons-catalog.json /tmp/cat.hidden
    expect_review_blocked "[rpc] missing catalog blocks review" "metadata|catalog|unavailable" '{"ids":["speedtest"]}'
    expect_apply_rejected "[rpc] missing catalog rejects apply" '{"ids":["speedtest"],"confirm":true}' "install_unavailable|metadata|catalog"
    mv /tmp/cat.hidden /etc/easywrt/addons-catalog.json
    # missing key
    mv /etc/easywrt/addons.pub /tmp/key.hidden
    expect_review_blocked "[rpc] missing trusted key blocks review" "key|signing" '{"ids":["speedtest"]}'
    expect_apply_rejected "[rpc] missing trusted key rejects apply" '{"ids":["speedtest"],"confirm":true}' "key|signing"
    mv /tmp/key.hidden /etc/easywrt/addons.pub
    # missing signature
    mv /etc/easywrt/addons-catalog.json.sig /tmp/sig.hidden
    expect_review_blocked "[rpc] missing signature blocks review" "signature" '{"ids":["speedtest"]}'
    expect_apply_rejected "[rpc] missing signature rejects apply" '{"ids":["speedtest"],"confirm":true}' "signature"
    mv /tmp/sig.hidden /etc/easywrt/addons-catalog.json.sig
    # bad signature
    cp -p /etc/easywrt/addons-catalog.json.sig /tmp/sig.good
    printf 'untrusted comment: bad fixture\nAAAA\n' > /etc/easywrt/addons-catalog.json.sig
    expect_review_blocked "[rpc] bad signature blocks review" "signature" '{"ids":["speedtest"]}'
    expect_apply_rejected "[rpc] bad signature rejects apply" '{"ids":["speedtest"],"confirm":true}' "signature"
    cp -p /tmp/sig.good /etc/easywrt/addons-catalog.json.sig
    # digest mismatch
    cp -p "$SPD_CAT" /tmp/spd.artifact.good
    printf 'x' >> "$SPD_CAT"
    expect_review_blocked "[rpc] digest mismatch blocks review" "match|signed catalog|digest" '{"ids":["speedtest"]}'
    expect_apply_rejected "[rpc] digest mismatch rejects apply" '{"ids":["speedtest"],"confirm":true}' "match|signed catalog|digest"
    cp -p /tmp/spd.artifact.good "$SPD_CAT"
    # missing artifact file
    mv "$SPD_CAT" /tmp/spd.artifact.hidden
    expect_review_blocked "[rpc] missing package file blocks review" "unavailable|missing" '{"ids":["speedtest"]}'
    mv /tmp/spd.artifact.hidden "$SPD_CAT"
    pkg_installed_any easywrt-addon-speedtest && fail "[rpc] negative verification mutated package DB" || pass "[rpc] verification failures made no package change"

    # explicit confirm required
    rpc_call apply '{"ids":["speedtest"]}'
    [ "$(rpc_field error || true)" = confirmation_required ] && pass "[rpc] apply without confirm requires explicit confirmation" || fail "[rpc] apply without confirm error=$(rpc_field error || true)"
    rpc_call apply '{"ids":["speedtest"],"operation":"install","confirm":false}'
    [ "$(rpc_field error || true)" = confirmation_required ] && pass "[rpc] apply with confirm=false requires explicit confirmation" || fail "[rpc] apply confirm=false error=$(rpc_field error || true)"
    pkg_installed_any easywrt-addon-speedtest && fail "[rpc] confirmation refusal mutated package DB" || pass "[rpc] confirmation refusal made no package change"

    # unknown id
    expect_review_blocked "[rpc] unknown add-on id blocks review" "unknown" '{"ids":["bogus"]}'
    expect_apply_rejected "[rpc] unknown add-on id rejects apply" '{"ids":["bogus"],"confirm":true}' "unknown|invalid"
    pkg_installed_any easywrt-addon-speedtest && fail "[rpc] unknown id mutated package DB" || pass "[rpc] unknown id made no package change"

    # missing dependency: usteer without easywrt-wifi
    if rpc_call apply '{"ids":["usteer"]}'; then
        if [ "$(rpc_field error || true)" = confirmation_required ]; then backend_usteer=1; fi
    fi
    if [ "$backend_usteer" = 1 ]; then
        expect_blocked_review_apply "[rpc] usteer without easywrt-wifi" "depend|easywrt-wifi|wifi" '{"ids":["usteer"]}' '{"ids":["usteer"],"confirm":true}'
        pkg_installed_any easywrt-addon-usteer && fail "[rpc] missing dependency mutated usteer package" || pass "[rpc] missing dependency made no package change"
    else
        info "backend does not support usteer RPC yet; missing dependency RPC case deferred"
    fi

    # busy: package manager lock. Verify the fixture really holds a native lock
    # before asserting contention; skip instead of false-passing when the
    # guest lacks a working flock.
    if [ "$pm" = apk ]; then lock=/lib/apk/db/lock; else lock=/var/lock/opkg.lock; fi
    mkdir -p "${lock%/*}"
    : > "$lock"
    if [ "$install_cap" = true ]; then
        inventory >/dev/null 2>&1 || true
        [ "$(jget /tmp/inv.json capabilities install 2>/dev/null || true)" = true ] && pass "[fixture-lock] unlocked package lock file is not reported busy" || fail "[fixture-lock] unlocked package lock file reported busy"
    fi
    lock_holder=
    lock_fixture_ok=0
    if command -v flock >/dev/null 2>&1; then
        probe="/tmp/lifecycle-flock-probe.$$"
        : > "$probe"
        if flock -n "$probe" -c true >/dev/null 2>&1; then
            flock "$lock" -c 'sleep 20' >/dev/null 2>&1 &
            lock_holder=$!
            sleep 1
            if kill -0 "$lock_holder" 2>/dev/null && ! flock -n "$lock" -c true >/dev/null 2>&1; then
                lock_fixture_ok=1
                pass "[fixture-lock] native package lock fixture holds $lock"
            fi
        fi
        rm -f "$probe"
    fi
    if [ "$lock_fixture_ok" = 1 ]; then
        inventory >/dev/null 2>&1 || true
        [ "$(jget /tmp/inv.json capabilities install 2>/dev/null || true)" = false ] && pass "[rpc] package manager lock reports install unavailable" || fail "[rpc] package manager lock not reflected in inventory"
        expect_blocked_review_apply "[rpc] package manager lock" "busy" '{"ids":["speedtest"]}' '{"ids":["speedtest"],"confirm":true}'
    else
        skip "[rpc] package-manager lock held test skipped: native flock fixture unavailable"
    fi
    if [ -n "$lock_holder" ]; then
        kill "$lock_holder" 2>/dev/null || :
        wait "$lock_holder" 2>/dev/null || :
    fi
    rm -f "$lock"
    # busy: update job
    mkdir -p /tmp/easywrt-update
    printf '{"id":"lifecycle-fixture","done":false,"pid":%s,"t0":%s}\n' "$$" "$(date +%s)" > /tmp/easywrt-update/job.json
    expect_blocked_review_apply "[rpc] active update job" "update" '{"ids":["speedtest"]}' '{"ids":["speedtest"],"confirm":true}'
    rm -rf /tmp/easywrt-update
    # busy: add-on lock held by a live process
    mkdir -p /var/lock/easywrt-addons.lock
    printf 'addon:%s:%s\n' "$$" "$(date +%s)" > /var/lock/easywrt-addons.lock/owner
    expect_blocked_review_apply "[rpc] live add-on lock" "Another add-on|progress|busy" '{"ids":["speedtest"]}' '{"ids":["speedtest"],"confirm":true}'
    rm -rf /var/lock/easywrt-addons.lock
    # low space via temporary tiny tmpfs on /overlay
    if mount -t tmpfs -o size=4k tmpfs /overlay >/dev/null 2>&1; then
        expect_blocked_review_apply "[fixture-space] tiny /overlay" "space|overlay" '{"ids":["speedtest"]}' '{"ids":["speedtest"],"confirm":true}'
        umount /overlay >/dev/null 2>&1 || true
    else
        skip "[fixture-space] tmpfs mount on /overlay unavailable in guest"
    fi
    pkg_installed_any easywrt-addon-speedtest && fail "[rpc] busy/space negatives mutated package DB" || pass "[rpc] busy/space negatives made no package change"
else
    skip "[rpc] signed catalog negative cases require a working backend catalog (blocker recorded)"
fi

# ---------------------------------------------------------------------------
scenario speedtest-signed-lifecycle
speedtest_install_mode=native
if [ "$backend_catalog_ok" = 1 ]; then
    speedtest_install_mode=rpc
    rpc_call review '{"ids":["speedtest"]}'
    [ "$(rpc_field can_apply || true)" = true ] && pass "[rpc] Speed Test review can_apply without mutation" || fail "[rpc] Speed Test review blocked: $(rpc_blockers | tr '\n' ' ')"
    pkg_installed_any easywrt-addon-speedtest && fail "[rpc] Speed Test review mutated package DB" || pass "[rpc] Speed Test review did not install"
    if apply_addon_op speedtest install true; then
        pass "[$([ "$apply_mode" = rpcd ] && echo rpc || echo direct-ucode-fallback)] Speed Test signed install applied"
    else
        fail "[$([ "$apply_mode" = rpcd ] && echo rpc || echo direct-ucode-fallback)] Speed Test signed install failed: $(cat /tmp/rpc.json | tr '\n' ' ')"
    fi
else
    blocker "Speed Test signed RPC unavailable (catalog/backend blocker recorded); testing native package hooks instead"
    native_install "$(artifact easywrt-addon-speedtest)" && pass "[native-hook] Speed Test native install applied" || fail "[native-hook] Speed Test native install failed: $(tail -3 /tmp/pkg.log | tr '\n' ' ')"
fi
pkg_installed easywrt-addon-speedtest "$version" && pass "[$speedtest_install_mode] Speed Test package DB entry present" || fail "[$speedtest_install_mode] Speed Test package DB entry missing"
check_present "[$speedtest_install_mode] Speed Test integration files installed" $SPEEDTEST_FILES
if [ "$backend_ready" = 1 ]; then
    inventory
    st=$(inv_field speedtest installed || true)
    act=$(inv_field speedtest action || true)
    can=$(inv_field speedtest can_remove || true)
    [ "$st" = true ] && pass "[$backend_mode] inventory reports Speed Test installed" || fail "[$backend_mode] inventory speedtest installed=$st"
    [ "$act" = open ] && pass "[$backend_mode] inventory Speed Test action=open" || fail "[$backend_mode] inventory Speed Test action=$act"
    if [ "$backend_catalog_ok" = 1 ]; then
        [ "$can" = true ] && pass "[$backend_mode] inventory Speed Test can_remove=true" || fail "[$backend_mode] inventory Speed Test can_remove=$can"
        mkdir -p /tmp/cortex-speedtest
        printf '#!/bin/sh\nsleep 300\n' > /tmp/cortex-speedtest-fixture
        chmod 755 /tmp/cortex-speedtest-fixture
        /tmp/cortex-speedtest-fixture >/dev/null 2>&1 &
        SPEEDTEST_FIXTURE_PID=$!
        printf '%s\n' "$SPEEDTEST_FIXTURE_PID" > /tmp/cortex-speedtest/pid
        printf '{"state":"running"}\n' > /tmp/cortex-speedtest/status.json
        inventory
        can=$(inv_field speedtest can_remove || true)
        [ "$can" = false ] && pass "[$backend_mode] active Speed Test blocks removal in inventory" || fail "[$backend_mode] active Speed Test can_remove=$can"
        rpc_call review '{"ids":["speedtest"],"operation":"remove"}'
        [ "$(rpc_field can_apply || true)" = false ] && pass "[rpc] active Speed Test blocks remove review" || fail "[rpc] active Speed Test remove review not blocked"
        if [ "$speedtest_install_mode" = rpc ]; then
            rpc_call apply '{"ids":["speedtest"],"operation":"remove","confirm":true}'
            [ "$(rpc_field ok || true)" = false ] && pass "[rpc] active Speed Test remove apply refused" || fail "[rpc] active Speed Test remove apply unexpectedly succeeded"
            pkg_installed_any easywrt-addon-speedtest && pass "[rpc] active Speed Test refusal kept package installed" || fail "[rpc] active Speed Test refusal removed package"
        fi
        [ -n "${SPEEDTEST_FIXTURE_PID:-}" ] && kill "$SPEEDTEST_FIXTURE_PID" 2>/dev/null || :
        rm -rf /tmp/cortex-speedtest /tmp/cortex-speedtest-fixture
    else
        skip "[$backend_mode] Speed Test can_remove/active guard checks skipped because signed RPC preflight is blocked"
    fi
fi

# ---------------------------------------------------------------------------
scenario optional-native-packages
if install_native_pkg easywrt-wifi && install_native_pkg easywrt-multiap; then
    pass "[native] Wi-Fi and Multi AP pilot packages installed"
else
    fail "[native] Wi-Fi/Multi AP install failed: $(tail -3 /tmp/pkg.log | tr '\n' ' ')"
fi
[ "$backend_mode" = rpcd ] && { rpcd_wait >/dev/null 2>&1 || true; }
pkg_installed easywrt-wifi "$version" && pass "[native] easywrt-wifi package DB present" || fail "[native] easywrt-wifi package DB missing"
pkg_installed easywrt-multiap "$version" && pass "[native] easywrt-multiap package DB present" || fail "[native] easywrt-multiap package DB missing"
check_present "[native] Wi-Fi and Multi AP files installed" \
    /usr/share/luci/menu.d/easywrt-wifi.json /usr/share/luci/menu.d/easywrt-multiap.json \
    /usr/share/rpcd/acl.d/easywrt-wifi.json /usr/share/rpcd/acl.d/easywrt-aps.json

# Detect AdGuard/uSteer backend support without mutating: apply without confirm
# must ask for confirmation only when the id is supported.
probe_backend_id() {
    id=$1
    if rpc_call apply "{\"ids\":[\"$id\"]}"; then
        err=$(rpc_field error || true)
        if [ "$err" = confirmation_required ]; then return 0; fi
        case "$err" in unsupported|invalid_id) return 1 ;; esac
        rpc_call review "{\"ids\":[\"$id\"]}"
        blockers=$(rpc_blockers || true)
        case "$blockers" in
            *"not available in the signed pilot catalog"*|*"Only Speed Test"*) return 1 ;;
        esac
        return 0
    fi
    return 1
}
if [ "$backend_catalog_ok" = 1 ]; then
    if probe_backend_id adguard; then
        backend_adguard=1
        pass "[rpc] backend exposes signed adguard lifecycle"
    else
        blocker "backend signed RPC does not yet support adguard; using native hook fallback for AdGuard tests"
    fi
    if [ "$backend_usteer" = 1 ] || probe_backend_id usteer; then
        backend_usteer=1
        pass "[rpc] backend exposes signed usteer lifecycle"
    else
        blocker "backend signed RPC does not yet support usteer; using native hook fallback for uSteer tests"
    fi
else
    blocker "signed adguard/usteer RPC not checked because catalog/backend is not ready; using native hook fallback"
fi
info "addon_lifecycle_modes speedtest=$speedtest_install_mode adguard=$([ "$backend_adguard" = 1 ] && echo rpc || echo native) usteer=$([ "$backend_usteer" = 1 ] && echo rpc || echo native)"

addon_supported() {
    case "$1" in
        speedtest) [ "$backend_catalog_ok" = 1 ] && echo 1 || echo 0 ;;
        adguard) [ "$backend_adguard" = 1 ] && echo 1 || echo 0 ;;
        usteer) [ "$backend_usteer" = 1 ] && echo 1 || echo 0 ;;
    esac
}
install_addon() {
    id=$1; pkg=$(addon_pkg "$id")
    if [ "$(addon_supported "$id")" = 1 ]; then
        apply_addon_op "$id" install true
        rc=$?
        [ "$rc" -eq 0 ] && [ "$(rpc_field ok || true)" = true ]
        return $?
    else
        native_install "$(artifact "$pkg")"
        rc=$?
        [ "$backend_mode" = rpcd ] && { rpcd_wait >/dev/null 2>&1 || true; }
        return $rc
    fi
}
remove_addon() {
    id=$1; pkg=$(addon_pkg "$id")
    if [ "$(addon_supported "$id")" = 1 ]; then
        apply_addon_op "$id" remove true
        rc=$?
        [ "$rc" -eq 0 ] && [ "$(rpc_field ok || true)" = true ]
        return $?
    else
        native_remove "$pkg"
        rc=$?
        [ "$backend_mode" = rpcd ] && { rpcd_wait >/dev/null 2>&1 || true; }
        return $rc
    fi
}
addon_mode_label() {
    if [ "$(addon_supported "$1")" = 1 ]; then
        if [ "$apply_mode" = rpcd ]; then echo signed-rpc; else echo direct-ucode-apply; fi
    else
        echo native-hook
    fi
}
wait_rpcd_objects() {
    i=0
    while [ "$i" -lt 5 ]; do
        ubus list 2>/dev/null | grep -qx "$1" && return 0
        sleep 1
        i=$((i + 1))
    done
    return 1
}

# ---------------------------------------------------------------------------
scenario usteer-dawn-and-service-states
# DAWN conflict through signed RPC when supported; always exercise status object.
if [ "$backend_usteer" = 1 ]; then
    cat > /etc/config/dawn <<'EOF'
config dawn 'dawn'
	option enabled '1'
EOF
    expect_blocked_review_apply "[rpc] DAWN enabled uSteer install" "dawn" '{"ids":["usteer"]}' '{"ids":["usteer"],"confirm":true}'
    pkg_installed_any easywrt-addon-usteer && fail "[rpc] DAWN conflict mutated usteer package" || pass "[rpc] DAWN conflict made no package change"
    cat > /etc/config/dawn <<'EOF'
config dawn 'dawn'
	option enabled '0'
EOF
    rpc_call review '{"ids":["usteer"]}'
    [ "$(rpc_field can_apply || true)" = true ] && pass "[rpc] explicitly disabled DAWN allows uSteer install review" || fail "[rpc] disabled DAWN still blocks uSteer: $(rpc_blockers | tr '\n' ' ')"
    rm -f /etc/config/dawn
else
    blocker "DAWN install-block behavior not verified through signed RPC because backend usteer support is unavailable"
fi

# uSteer missing state: install only adds integration, setup detection reports setup.
ust_mode=$(addon_mode_label usteer)
if install_addon usteer; then
    pass "[$ust_mode] uSteer install succeeded with missing daemon state"
else
    fail "[$ust_mode] uSteer install failed with missing daemon state: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
fi
ust_mode=$(addon_mode_label usteer)
check_present "[$ust_mode] uSteer integration files installed" $USTEER_FILES
check_absent "[$ust_mode] uSteer install created no usteer config/init/bin" /etc/config/usteer /etc/init.d/usteer /usr/sbin/usteer
if [ "$backend_ready" = 1 ]; then
    inventory
    [ "$(inv_field usteer action || true)" = setup ] && pass "[$backend_mode] uSteer missing service reports action=setup" || fail "[$backend_mode] uSteer missing service action=$(inv_field usteer action || true)"
    if wait_rpcd_objects easywrt.usteer; then
        ubus call easywrt.usteer status > /tmp/ust-status.json 2>/dev/null || true
        [ "$(jget /tmp/ust-status.json config 2>/dev/null || true)" = false ] && pass "[real-rpcd] easywrt.usteer status config=false when missing" || fail "[real-rpcd] easywrt.usteer missing config detection failed"
        [ "$(jget /tmp/ust-status.json service 2>/dev/null || true)" = false ] && pass "[real-rpcd] easywrt.usteer status service=false when missing" || fail "[real-rpcd] easywrt.usteer missing service detection failed"
    else
        fail "[real-rpcd] easywrt.usteer object unavailable after uSteer install"
    fi
fi
if remove_addon usteer; then
    pass "[$ust_mode] uSteer remove succeeded with missing daemon state"
else
    fail "[$ust_mode] uSteer remove failed: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
fi
pkg_installed_any easywrt-addon-usteer && fail "[$ust_mode] uSteer still installed after missing-state remove" || pass "[$ust_mode] uSteer package removed"
check_absent "[$ust_mode] uSteer integration files removed" $USTEER_FILES
check_absent "[$ust_mode] uSteer remove left no daemon files" /etc/config/usteer /etc/init.d/usteer /usr/sbin/usteer

# Disabled/external uSteer state, then procd-managed stub running state.
cat > /etc/config/usteer <<'EOF'
config usteer 'usteer'
	option enabled '0'
	option network 'lan'
EOF
cat > /etc/init.d/usteer <<'EOF'
#!/bin/sh
echo "usteer $*" >> /tmp/usteer-init-calls.log
exit 0
EOF
chmod 755 /etc/init.d/usteer
UST_CFG_HASH=$(sha_file /etc/config/usteer)
UST_INIT_HASH=$(sha_file /etc/init.d/usteer)
rm -f /tmp/usteer-init-calls.log
if install_addon usteer; then
    pass "[$ust_mode] uSteer install succeeded with disabled external service/config"
else
    fail "[$ust_mode] uSteer install failed with disabled fixture: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
fi
[ "$(sha_file /etc/config/usteer)" = "$UST_CFG_HASH" ] && pass "[$ust_mode] uSteer install left external config unchanged" || fail "[$ust_mode] uSteer install changed config"
[ "$(sha_file /etc/init.d/usteer)" = "$UST_INIT_HASH" ] && pass "[$ust_mode] uSteer install left external init unchanged" || fail "[$ust_mode] uSteer install changed init"
[ ! -e /tmp/usteer-init-calls.log ] && pass "[$ust_mode] uSteer install did not start/stop/enable/disable service" || fail "[$ust_mode] uSteer install called init: $(cat /tmp/usteer-init-calls.log)"
[ ! -e /etc/rc.d/S95usteer ] && [ ! -e /etc/rc.d/S99usteer ] && pass "[$ust_mode] uSteer install did not enable service" || fail "[$ust_mode] uSteer install created rc.d enable link"
if [ "$backend_ready" = 1 ]; then
    inventory
    [ "$(inv_field usteer action || true)" = open ] && pass "[$backend_mode] uSteer existing config/service reports action=open" || fail "[$backend_mode] uSteer existing state action=$(inv_field usteer action || true)"
    ubus call easywrt.usteer status > /tmp/ust-status.json 2>/dev/null || true
    [ "$(jget /tmp/ust-status.json config 2>/dev/null || true)" = true ] && [ "$(jget /tmp/ust-status.json service 2>/dev/null || true)" = true ] && pass "[real-rpcd] easywrt.usteer status detects fixture config+service" || fail "[real-rpcd] easywrt.usteer status did not detect fixture config+service"
fi
# Replace fixture with a real procd-managed stub process and enable it.
cat > /etc/init.d/usteer <<'EOF'
#!/bin/sh /etc/rc.common
USE_PROCD=1
START=95
start_service() {
	procd_open_instance
	procd_set_param command /bin/sleep 601
	procd_set_param respawn
	procd_close_instance
}
EOF
chmod 755 /etc/init.d/usteer
UST_INIT_HASH=$(sha_file /etc/init.d/usteer)
/etc/init.d/usteer enable >/dev/null 2>&1 || true
/etc/init.d/usteer start >/dev/null 2>&1 || true
i=0
while [ "$i" -lt 3 ]; do
    ubus call service list '{"name":"usteer"}' > /tmp/ust-service.before 2>/dev/null || true
    grep -Eq '"running":[[:space:]]*true' /tmp/ust-service.before && break
    sleep 1
    i=$((i + 1))
done
grep -Eq '"running":[[:space:]]*true' /tmp/ust-service.before && pass "[fixture-procd-stub] uSteer fixture stub service is running under procd" || fail "[fixture-procd-stub] uSteer fixture stub did not start"
UST_PID=$(grep -Eo '"pid":[[:space:]]*[0-9]+' /tmp/ust-service.before | head -1 | grep -Eo '[0-9]+' || true)
[ -n "$UST_PID" ] && [ -d "/proc/$UST_PID" ] && pass "[fixture-procd-stub] uSteer fixture stub pid recorded" || fail "[fixture-procd-stub] uSteer fixture stub pid missing"
if remove_addon usteer; then
    pass "[$ust_mode] uSteer remove succeeded with running external service"
else
    fail "[$ust_mode] uSteer remove failed: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
fi
pkg_installed_any easywrt-addon-usteer && fail "[$ust_mode] uSteer still installed after remove" || pass "[$ust_mode] uSteer package removed"
check_absent "[$ust_mode] uSteer integration files removed after remove" $USTEER_FILES
[ "$(sha_file /etc/config/usteer)" = "$UST_CFG_HASH" ] && pass "[$ust_mode] uSteer removal left external config unchanged" || fail "[$ust_mode] uSteer removal changed config"
[ "$(sha_file /etc/init.d/usteer)" = "$UST_INIT_HASH" ] && pass "[$ust_mode] uSteer removal left external init unchanged" || fail "[$ust_mode] uSteer removal changed init"
ubus call service list '{"name":"usteer"}' > /tmp/ust-service.after 2>/dev/null || true
grep -Eq '"running":[[:space:]]*true' /tmp/ust-service.after && [ -d "/proc/$UST_PID" ] && pass "[$ust_mode] uSteer removal left external service running (pid unchanged)" || fail "[$ust_mode] uSteer removal stopped/changed external service"
[ -e /etc/rc.d/S95usteer ] || [ -e /etc/rc.d/S99usteer ] && pass "[$ust_mode] uSteer removal left external enable link untouched" || fail "[$ust_mode] uSteer removal removed external enable link"

# Explicit DAWN removal path allows install again, then keep uSteer installed for later checks.
if [ "$backend_usteer" = 1 ]; then
    cat > /etc/config/dawn <<'EOF'
config dawn 'dawn'
	option enabled '1'
EOF
    expect_review_blocked "[rpc] DAWN re-enabled blocks uSteer install review again" "dawn" '{"ids":["usteer"]}'
    rm -f /etc/config/dawn
    rpc_call review '{"ids":["usteer"]}'
    [ "$(rpc_field can_apply || true)" = true ] && pass "[rpc] DAWN removal allows uSteer install review" || fail "[rpc] DAWN removal still blocks uSteer"
fi
# Keep fixture service running for ACL/restart checks; reinstall usteer.
if install_addon usteer; then
    pass "[$ust_mode] uSteer reinstalled for ACL/restart checks"
else
    fail "[$ust_mode] uSteer reinstall failed: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
fi
# Stop/disable fixture service only after final removal (later).

# ---------------------------------------------------------------------------
scenario adguard-service-states-and-removal-guards
adg_mode=$(addon_mode_label adguard)
protection_obj_ok=0
protection_obj_blocked=0
check_protection_object() {
    if ubus list 2>/dev/null | grep -qx easywrt.protection; then
        protection_obj_ok=1
        return 0
    fi
    if [ "$protection_obj_blocked" = 0 ]; then
        protection_obj_blocked=1
        rpcd_restart >/dev/null 2>&1 || true
        if ubus list 2>/dev/null | grep -qx easywrt.protection; then
            protection_obj_ok=1
            return 0
        fi
        blocker "[real-rpcd] easywrt.protection plugin unavailable after rpcd restart"
    fi
    return 1
}
# Missing state.
if install_addon adguard; then
    pass "[$adg_mode] AdGuard install succeeded with missing daemon state"
else
    fail "[$adg_mode] AdGuard install failed with missing daemon state: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
fi
check_present "[$adg_mode] AdGuard integration files installed" $ADGUARD_FILES
check_absent "[$adg_mode] AdGuard install created no AdGuard config/init/bin" /etc/adguardhome/adguardhome.yaml /etc/init.d/adguardhome /usr/bin/AdGuardHome
if [ "$backend_ready" = 1 ]; then
    inventory
    [ "$(inv_field adguard action || true)" = setup ] && pass "[$backend_mode] AdGuard missing service reports action=setup" || fail "[$backend_mode] AdGuard missing action=$(inv_field adguard action || true)"
    if check_protection_object; then
        ubus call easywrt.protection engine '{"summary":false}' > /tmp/agh-engine.json 2>/dev/null || true
        [ "$(jget /tmp/agh-engine.json installed 2>/dev/null || true)" = false ] && [ "$(jget /tmp/agh-engine.json running 2>/dev/null || true)" = false ] && pass "[real-rpcd] easywrt.protection engine reports missing daemon" || fail "[real-rpcd] easywrt.protection missing-state detection failed"
    else
        fail "[real-rpcd] easywrt.protection missing-state engine check failed (object unavailable)"
    fi
fi
if remove_addon adguard; then
    pass "[$adg_mode] AdGuard remove succeeded with missing daemon state"
else
    fail "[$adg_mode] AdGuard remove failed: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
fi
pkg_installed_any easywrt-addon-adguard && fail "[$adg_mode] AdGuard still installed after missing-state remove" || pass "[$adg_mode] AdGuard package removed"
check_absent "[$adg_mode] AdGuard integration files removed" $ADGUARD_FILES
check_absent "[$adg_mode] AdGuard remove left no daemon files" /etc/adguardhome/adguardhome.yaml /etc/init.d/adguardhome /usr/bin/AdGuardHome

# Disabled external state.
mkdir -p /etc/adguardhome
cat > /etc/adguardhome/adguardhome.yaml <<'EOF'
http:
  address: 127.0.0.1:3081
users:
  - name: admin
    password: $2a$10$fixturefixturefixturefixturefixturefixturefixturefixturefixture
dns:
  port: 53
EOF
cat > /etc/init.d/adguardhome <<'EOF'
#!/bin/sh
echo "adguardhome $*" >> /tmp/adguard-init-calls.log
exit 0
EOF
chmod 755 /etc/init.d/adguardhome
ADG_CFG_HASH=$(sha_file /etc/adguardhome/adguardhome.yaml)
ADG_INIT_HASH=$(sha_file /etc/init.d/adguardhome)
rm -f /tmp/adguard-init-calls.log
if install_addon adguard; then
    pass "[$adg_mode] AdGuard install succeeded with disabled external service/config"
else
    fail "[$adg_mode] AdGuard install failed with disabled fixture: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
fi
[ "$(sha_file /etc/adguardhome/adguardhome.yaml)" = "$ADG_CFG_HASH" ] && pass "[$adg_mode] AdGuard install left external config/DNS unchanged" || fail "[$adg_mode] AdGuard install changed config"
[ "$(sha_file /etc/init.d/adguardhome)" = "$ADG_INIT_HASH" ] && pass "[$adg_mode] AdGuard install left external init unchanged" || fail "[$adg_mode] AdGuard install changed init"
[ ! -e /tmp/adguard-init-calls.log ] && pass "[$adg_mode] AdGuard install did not start/stop/enable/disable service" || fail "[$adg_mode] AdGuard install called init: $(cat /tmp/adguard-init-calls.log)"
if [ "$backend_ready" = 1 ]; then
    inventory
    [ "$(inv_field adguard action || true)" = setup ] && printf '%s' "$(inv_field adguard reason || true)" | grep -q 'Connect EasyWRT' && pass "[$backend_mode] AdGuard config with users but no saved access reports action=setup" || fail "[$backend_mode] AdGuard setup detection failed (action=$(inv_field adguard action || true) reason=$(inv_field adguard reason || true))"
    mkdir -p /etc/easywrt-protection
    chmod 700 /etc/easywrt-protection
    printf '{"user":"easywrt_fixture","password":"fixture-not-secret","host":"127.0.0.1","port":3081}\n' > /etc/easywrt-protection/access.json
    chmod 600 /etc/easywrt-protection/access.json
    inventory
    [ "$(inv_field adguard action || true)" = open ] && pass "[$backend_mode] AdGuard saved access reports action=open (ready)" || fail "[$backend_mode] AdGuard ready state action=$(inv_field adguard action || true)"
    if check_protection_object; then
        ubus call easywrt.protection engine '{"summary":false}' > /tmp/agh-engine.json 2>/dev/null || true
        [ "$(jget /tmp/agh-engine.json installed 2>/dev/null || true)" = true ] && [ "$(jget /tmp/agh-engine.json running 2>/dev/null || true)" = false ] && pass "[real-rpcd] easywrt.protection engine reports installed but not running" || fail "[real-rpcd] easywrt.protection disabled-state detection failed"
    else
        fail "[real-rpcd] easywrt.protection disabled-state engine check failed (object unavailable)"
    fi
    rm -f /etc/easywrt-protection/access.json
fi
if remove_addon adguard; then
    pass "[$adg_mode] AdGuard remove succeeded with disabled external service/config"
else
    fail "[$adg_mode] AdGuard remove failed with disabled fixture: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
fi
pkg_installed_any easywrt-addon-adguard && fail "[$adg_mode] AdGuard still installed after disabled-state remove" || pass "[$adg_mode] AdGuard package removed"
check_absent "[$adg_mode] AdGuard integration files removed after disabled-state remove" $ADGUARD_FILES
[ "$(sha_file /etc/adguardhome/adguardhome.yaml)" = "$ADG_CFG_HASH" ] && [ "$(sha_file /etc/init.d/adguardhome)" = "$ADG_INIT_HASH" ] && pass "[$adg_mode] AdGuard disabled-state removal left config/init untouched" || fail "[$adg_mode] AdGuard removal changed disabled fixture"

# Running external service/config (real procd, stub process; not the real daemon).
cat > /etc/init.d/adguardhome <<'EOF'
#!/bin/sh /etc/rc.common
USE_PROCD=1
START=95
start_service() {
	procd_open_instance
	procd_set_param command /bin/sleep 602
	procd_set_param respawn
	procd_close_instance
}
EOF
chmod 755 /etc/init.d/adguardhome
ADG_INIT_HASH=$(sha_file /etc/init.d/adguardhome)
/etc/init.d/adguardhome enable >/dev/null 2>&1 || true
/etc/init.d/adguardhome start >/dev/null 2>&1 || true
i=0
while [ "$i" -lt 3 ]; do
    ubus call service list '{"name":"adguardhome"}' > /tmp/agh-service.before 2>/dev/null || true
    grep -Eq '"running":[[:space:]]*true' /tmp/agh-service.before && break
    sleep 1
    i=$((i + 1))
done
grep -Eq '"running":[[:space:]]*true' /tmp/agh-service.before && pass "[fixture-procd-stub] AdGuard fixture stub service is running under procd" || fail "[fixture-procd-stub] AdGuard fixture stub did not start"
ADG_PID=$(grep -Eo '"pid":[[:space:]]*[0-9]+' /tmp/agh-service.before | head -1 | grep -Eo '[0-9]+' || true)
[ -n "$ADG_PID" ] && [ -d "/proc/$ADG_PID" ] && pass "[fixture-procd-stub] AdGuard fixture stub pid recorded" || fail "[fixture-procd-stub] AdGuard fixture stub pid missing"
if install_addon adguard; then
    pass "[$adg_mode] AdGuard install succeeded with running external service/config"
else
    fail "[$adg_mode] AdGuard install failed with running external service: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
fi
[ "$(sha_file /etc/adguardhome/adguardhome.yaml)" = "$ADG_CFG_HASH" ] && pass "[$adg_mode] AdGuard install left running external config/DNS unchanged" || fail "[$adg_mode] AdGuard install changed running config"
[ "$(sha_file /etc/init.d/adguardhome)" = "$ADG_INIT_HASH" ] && pass "[$adg_mode] AdGuard install left running external init unchanged" || fail "[$adg_mode] AdGuard install changed running init"
ubus call service list '{"name":"adguardhome"}' > /tmp/agh-service.install 2>/dev/null || true
grep -Eq '"running":[[:space:]]*true' /tmp/agh-service.install && [ -d "/proc/$ADG_PID" ] && pass "[$adg_mode] AdGuard install left external service running (pid unchanged)" || fail "[$adg_mode] AdGuard install stopped/changed external service"
if [ "$backend_ready" = 1 ]; then
    inventory
    [ "$(inv_field adguard action || true)" = setup ] && pass "[$backend_mode] AdGuard running service without saved access still reports action=setup" || fail "[$backend_mode] AdGuard running setup state action=$(inv_field adguard action || true)"
    mkdir -p /etc/easywrt-protection
    chmod 700 /etc/easywrt-protection
    printf '{"user":"easywrt_fixture","password":"fixture-not-secret","host":"127.0.0.1","port":3081}\n' > /etc/easywrt-protection/access.json
    chmod 600 /etc/easywrt-protection/access.json
    inventory
    [ "$(inv_field adguard action || true)" = open ] && pass "[$backend_mode] AdGuard running external state with saved access reports action=open (ready)" || fail "[$backend_mode] AdGuard running state action=$(inv_field adguard action || true)"
    if check_protection_object; then
        ubus call easywrt.protection engine '{"summary":false}' > /tmp/agh-engine.json 2>/dev/null || true
        [ "$(jget /tmp/agh-engine.json installed 2>/dev/null || true)" = true ] && [ "$(jget /tmp/agh-engine.json running 2>/dev/null || true)" = true ] && [ "$(jget /tmp/agh-engine.json available 2>/dev/null || true)" = false ] && pass "[real-rpcd] easywrt.protection engine reports installed+running fixture with unavailable API" || fail "[real-rpcd] easywrt.protection running-state detection failed"
    else
        fail "[real-rpcd] easywrt.protection running-state engine check failed (object unavailable)"
    fi
    rm -f /etc/easywrt-protection/access.json
fi

# Removal guards: .account-lock, access.json, easywrt_<hex> account in yaml.
mkdir -p /etc/easywrt-protection
chmod 700 /etc/easywrt-protection
cp -p /etc/adguardhome/adguardhome.yaml /tmp/agh.yaml.good
ensure_adguard_installed() {
    if ! pkg_installed_any easywrt-addon-adguard; then
        info "[$adg_mode] AdGuard package was removed despite refusal; reinstalling to continue guard coverage"
        if install_addon adguard; then
            pass "[$adg_mode] AdGuard reinstalled after package-manager guard bypass"
        else
            fail "[$adg_mode] AdGuard reinstall failed: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
        fi
    fi
}
for guard in account-lock access-json easywrt-account; do
    ensure_adguard_installed
    case "$guard" in
        account-lock)
            mkdir -p /etc/easywrt-protection/.account-lock
            guard_cfg_hash=$ADG_CFG_HASH
            ;;
        access-json)
            printf '{"user":"easywrt_fixture","password":"fixture-not-secret","host":"127.0.0.1","port":3081}\n' > /etc/easywrt-protection/access.json
            chmod 600 /etc/easywrt-protection/access.json
            guard_cfg_hash=$ADG_CFG_HASH
            ;;
        easywrt-account)
            cp -p /tmp/agh.yaml.good /etc/adguardhome/adguardhome.yaml
            cat > /etc/adguardhome/adguardhome.yaml <<'EOF'
http:
  address: 127.0.0.1:3081
users:
  - name: admin
    password: $2a$10$fixturefixturefixturefixturefixturefixturefixturefixturefixture
  - name: easywrt_0123456789abcdef0123456789abcdef
    password: $2a$10$fixturefixturefixturefixturefixturefixturefixturefixturefixture
dns:
  port: 53
EOF
            guard_cfg_hash=$(sha_file /etc/adguardhome/adguardhome.yaml)
            ;;
    esac
    if remove_addon adguard; then
        if grep -q 'cannot remove the AdGuard Home integration' /tmp/pkg.log 2>/dev/null; then
            fail "[$adg_mode] AdGuard removal succeeded with $guard present (hook refused but package manager ignored pre-deinstall failure)"
        else
            fail "[$adg_mode] AdGuard removal succeeded with $guard present"
        fi
    else
        pass "[$adg_mode] AdGuard removal refused while $guard exists"
    fi
    if pkg_installed_any easywrt-addon-adguard; then
        pass "[$adg_mode] AdGuard stayed installed after $guard refusal"
    else
        fail "[$adg_mode] AdGuard removed despite $guard"
    fi
    if [ "$(addon_supported adguard)" = 1 ]; then
        if native_remove easywrt-addon-adguard; then
            if grep -q 'cannot remove the AdGuard Home integration' /tmp/pkg.log 2>/dev/null; then
                if [ "$pm" = apk ]; then
                    blocker "[hook] APK ignored pre-deinstall failure for AdGuard $guard (signed RPC guard blocks first)"
                else
                    fail "[hook] AdGuard package removal succeeded with $guard (hook refused but package manager ignored pre-deinstall failure)"
                fi
            else
                fail "[hook] AdGuard package removal succeeded with $guard (hook refusal not observed)"
            fi
        else
            pass "[hook] AdGuard package removal refused by real package manager with $guard"
        fi
        if pkg_installed_any easywrt-addon-adguard; then
            pass "[hook] AdGuard stayed installed after $guard hook refusal"
        else
            if [ "$pm" = apk ]; then
                blocker "[hook] APK purged AdGuard despite $guard hook refusal (signed RPC guard blocks first)"
            else
                fail "[hook] AdGuard removed despite $guard hook refusal"
            fi
        fi
    fi
    [ -d "/proc/$ADG_PID" ] && [ "$(sha_file /etc/adguardhome/adguardhome.yaml)" = "$guard_cfg_hash" ] && pass "[$adg_mode] $guard refusal left service/config untouched" || fail "[$adg_mode] $guard refusal changed service/config"
    case "$guard" in
        account-lock) rmdir /etc/easywrt-protection/.account-lock ;;
        access-json) rm -f /etc/easywrt-protection/access.json ;;
        easywrt-account) cp -p /tmp/agh.yaml.good /etc/adguardhome/adguardhome.yaml ;;
    esac
done
ensure_adguard_installed
# Leave AdGuard installed through ACL/restart checks; final removal later.

# ---------------------------------------------------------------------------
scenario issue1-core-degradation
cat > /tmp/deps-check.uc <<'UCODE'
'use strict';
import { readfile } from 'fs';
let report = null;
try { report = json(readfile(ARGV[0]) ?? ''); } catch (e) {}
let allowed = {
	live: [ 'ucode-mod-uloop', 'ethtool' ],
	clients: [ 'ucode-mod-socket', 'ucode-mod-uloop', 'ucode-mod-rtnl', 'ucode-mod-digest' ],
	activity: [ 'nlbwmon', 'luci-app-nlbwmon' ],
	history: [ 'luci-app-statistics', 'rrdtool1', 'collectd-mod-interface', 'collectd-mod-rrdtool' ],
	measurements: [ 'ucode-mod-socket', 'curl' ],
	channels: [ 'ucode-mod-uloop', 'ucode-mod-nl80211' ],
	protection: [ 'ucode-mod-socket' ],
	protection_pairing: [ 'python3-light', 'python3-bcrypt', 'coreutils-stat', 'curl' ]
};
if (type(report) != 'object' || type(report.missing) != 'object') { print('invalid'); exit(1); }
let expected = sort(keys(allowed));
let feature_keys = sort(keys(report.missing));
if (sprintf('%J', feature_keys) != sprintf('%J', expected)) { print('keys=' + join(',', feature_keys)); exit(1); }
for (let feature in feature_keys) {
	let values = report.missing[feature];
	if (type(values) != 'array') { print('not-array:' + feature); exit(1); }
	for (let name in values)
		if (type(name) != 'string' || index(allowed[feature], name) < 0) {
			print('unexpected:' + feature + ':' + name); exit(1);
		}
}
print('ok');
UCODE
dep_missing() { jget /tmp/issue1-deps.json missing "$1" '*' 2>/dev/null | tr '\n' ' '; }
dep_expect() {
    desc=$1; feature=$2; pkg=$3; want=$4
    got=$(dep_missing "$feature")
    case " $got " in
        *" $pkg "*) has=1 ;;
        *) has=0 ;;
    esac
    if [ "$has" = "$want" ]; then
        pass "$desc"
    else
        fail "$desc (missing[$feature]=$got want_missing=$want)"
    fi
}
if ! ubus list 2>/dev/null | grep -qx easywrt; then
    rpcd_reload >/dev/null 2>&1 || true
fi
if ubus list 2>/dev/null | grep -qx easywrt && ubus -t 5 call easywrt dependencies > /tmp/issue1-deps.json 2>/tmp/issue1-deps.err; then
    if [ "$(ucode /tmp/deps-check.uc /tmp/issue1-deps.json 2>/dev/null)" = ok ]; then
        pass "[issue1-deps] easywrt.dependencies reports exact feature keys and contract package names"
    else
        fail "[issue1-deps] invalid dependency report: $(ucode /tmp/deps-check.uc /tmp/issue1-deps.json 2>&1 | head -1)"
    fi
    if [ -x /usr/bin/python3 ]; then py_light=0; else py_light=1; fi
    if [ -x /usr/bin/python3 ] && /usr/bin/python3 -I -c 'import bcrypt' >/dev/null 2>&1; then py_bcrypt=0; else py_bcrypt=1; fi
    stat_ok=0
    for sp in /usr/bin/stat /bin/stat; do
        if [ -x "$sp" ] && "$sp" -c '%u:%a' / >/dev/null 2>&1; then stat_ok=1; break; fi
    done
    if [ "$stat_ok" = 1 ]; then stat_missing=0; else stat_missing=1; fi
    if [ -x /usr/bin/curl ]; then curl_missing=0; else curl_missing=1; fi
    if [ -x /usr/sbin/nlbwmon ]; then act_nlb=0; else act_nlb=1; fi
    if [ -e /usr/libexec/nlbwmon-action ]; then act_luci=0; else act_luci=1; fi
    if [ -e /etc/config/luci_statistics ]; then hist_luci=0; else hist_luci=1; fi
    if [ -x /usr/bin/rrdtool ]; then hist_rrd=0; else hist_rrd=1; fi
    if [ -e /usr/lib/collectd/interface.so ]; then hist_if=0; else hist_if=1; fi
    if [ -e /usr/lib/collectd/rrdtool.so ]; then hist_rrdtool=0; else hist_rrdtool=1; fi
    info "dependency_actual socket_present=$socket_module_present curl_missing=$curl_missing python3_light_missing=$py_light python3_bcrypt_missing=$py_bcrypt stat_missing=$stat_missing nlbwmon_missing=$act_nlb luci_nlbwmon_missing=$act_luci luci_statistics_missing=$hist_luci rrdtool_missing=$hist_rrd collectd_interface_missing=$hist_if collectd_rrdtool_missing=$hist_rrdtool"
    if [ "$socket_module_present" = 0 ]; then
        dep_expect "[issue1-deps] clients reports missing ucode-mod-socket" clients ucode-mod-socket 1
        dep_expect "[issue1-deps] measurements reports missing ucode-mod-socket" measurements ucode-mod-socket 1
        dep_expect "[issue1-deps] protection reports missing ucode-mod-socket" protection ucode-mod-socket 1
    else
        dep_expect "[issue1-deps] clients does not report missing ucode-mod-socket when module loads" clients ucode-mod-socket 0
        dep_expect "[issue1-deps] protection does not report missing ucode-mod-socket when module loads" protection ucode-mod-socket 0
    fi
    dep_expect "[issue1-deps] measurements curl matches guest" measurements curl "$curl_missing"
    dep_expect "[issue1-deps] protection_pairing python3-light matches guest" protection_pairing python3-light "$py_light"
    dep_expect "[issue1-deps] protection_pairing python3-bcrypt matches guest" protection_pairing python3-bcrypt "$py_bcrypt"
    dep_expect "[issue1-deps] protection_pairing coreutils-stat matches guest" protection_pairing coreutils-stat "$stat_missing"
    dep_expect "[issue1-deps] protection_pairing curl matches guest" protection_pairing curl "$curl_missing"
    dep_expect "[issue1-deps] activity nlbwmon matches guest" activity nlbwmon "$act_nlb"
    dep_expect "[issue1-deps] activity luci-app-nlbwmon matches guest" activity luci-app-nlbwmon "$act_luci"
    dep_expect "[issue1-deps] history luci-app-statistics matches guest" history luci-app-statistics "$hist_luci"
    dep_expect "[issue1-deps] history rrdtool1 matches guest" history rrdtool1 "$hist_rrd"
    dep_expect "[issue1-deps] history collectd-mod-interface matches guest" history collectd-mod-interface "$hist_if"
    dep_expect "[issue1-deps] history collectd-mod-rrdtool matches guest" history collectd-mod-rrdtool "$hist_rrdtool"
else
    fail "[issue1-deps] easywrt.dependencies RPC unavailable: $(head -1 /tmp/issue1-deps.err 2>/dev/null)"
fi

ownership_bak=0
if [ -f /etc/easywrt/service-ownership.json ]; then
    cp -p /etc/easywrt/service-ownership.json /tmp/issue1-ownership.bak
    ownership_bak=1
fi
access_bak=0
if [ -f /etc/easywrt-protection/access.json ]; then
    cp -p /etc/easywrt-protection/access.json /tmp/issue1-access.bak
    access_bak=1
fi
restore_issue1_protection_state() {
    if [ "$ownership_bak" = 1 ]; then
        cp -p /tmp/issue1-ownership.bak /etc/easywrt/service-ownership.json
    else
        rm -f /etc/easywrt/service-ownership.json
    fi
    if [ "$access_bak" = 1 ]; then
        cp -p /tmp/issue1-access.bak /etc/easywrt-protection/access.json
    else
        rm -f /etc/easywrt-protection/access.json
    fi
    rm -f /tmp/issue1-ownership.bak /tmp/issue1-access.bak
}
if ! ubus list 2>/dev/null | grep -qx easywrt.protection; then
    rpcd_restart >/dev/null 2>&1 || true
fi
if wait_rpcd_objects easywrt.protection; then
    pass "[real-rpcd] easywrt.protection object is registered without relying on socket.so"
else
    fail "[real-rpcd] easywrt.protection object unavailable"
fi
expect_protection_dependency() {
    desc=$1; meth=$2; args=$3
    if ubus -t 5 call easywrt.protection "$meth" "$args" > /tmp/issue1-prot.json 2>/tmp/issue1-prot.err; then
        err=$(jget /tmp/issue1-prot.json error 2>/dev/null || true)
        miss=$(jget /tmp/issue1-prot.json missing '*' 2>/dev/null | tr '\n' ' ')
        if [ "$err" = dependency ] && printf '%s\n' "$miss" | grep -qw ucode-mod-socket; then
            pass "$desc"
        else
            fail "$desc (error=$err missing=$miss)"
        fi
    else
        fail "$desc (rpc failed: $(head -1 /tmp/issue1-prot.err 2>/dev/null))"
    fi
}
mkdir -p /etc/easywrt-protection /etc/easywrt
chmod 700 /etc/easywrt-protection
printf '{"user":"easywrt_fixture","password":"fixture-not-secret","host":"127.0.0.1","port":3081}\n' > /etc/easywrt-protection/access.json
chmod 600 /etc/easywrt-protection/access.json
printf '{"schema":1,"services":{"adguard":{"mode":"connected","origin":"existing"}}}\n' > /etc/easywrt/service-ownership.json
chmod 600 /etc/easywrt/service-ownership.json
if [ "$socket_module_present" = 0 ]; then
    if ubus -t 5 call easywrt.protection engine '{"summary":false}' > /tmp/issue1-engine.json 2>/tmp/issue1-engine.err; then
        err=$(jget /tmp/issue1-engine.json error 2>/dev/null || true)
        miss=$(jget /tmp/issue1-engine.json missing '*' 2>/dev/null | tr '\n' ' ')
        if [ "$err" = dependency ] && printf '%s\n' "$miss" | grep -qw ucode-mod-socket; then
            pass "[issue1-protection] engine returns dependency/missing ucode-mod-socket with socket.so absent"
        else
            fail "[issue1-protection] engine missing dependency shape (error=$err missing=$miss)"
        fi
        [ "$(jget /tmp/issue1-engine.json installed 2>/dev/null || true)" = true ] && pass "[issue1-protection] engine preserves installed=true for fixture AdGuard" || fail "[issue1-protection] engine lost installed state"
        [ "$(jget /tmp/issue1-engine.json running 2>/dev/null || true)" = true ] && pass "[issue1-protection] engine preserves running=true for procd fixture stub" || fail "[issue1-protection] engine lost running state"
        [ "$(jget /tmp/issue1-engine.json saved 2>/dev/null || true)" = true ] && pass "[issue1-protection] engine preserves saved=true for fixture access" || fail "[issue1-protection] engine lost saved state"
        [ "$(jget /tmp/issue1-engine.json ownership mode 2>/dev/null || true)" = connected ] && pass "[issue1-protection] engine preserves connected ownership state" || fail "[issue1-protection] engine lost ownership state"
        [ "$(jget /tmp/issue1-engine.json status installed 2>/dev/null || true)" = true ] && [ "$(jget /tmp/issue1-engine.json status running 2>/dev/null || true)" = true ] && [ "$(jget /tmp/issue1-engine.json status saved 2>/dev/null || true)" = true ] && pass "[issue1-protection] engine status preserves installed/running/saved" || fail "[issue1-protection] engine status lost fields"
    else
        fail "[issue1-protection] engine RPC failed: $(head -1 /tmp/issue1-engine.err 2>/dev/null)"
    fi
    expect_protection_dependency "[issue1-protection] snapshot returns dependency error not auth" snapshot '{"user":"admin","password":"fixture-not-secret"}'
    expect_protection_dependency "[issue1-protection] snapshot without saved access returns dependency error not auth" snapshot '{"user":"","password":""}'
    expect_protection_dependency "[issue1-protection] configure returns dependency error not auth" configure '{"user":"admin","password":"fixture-not-secret","action":"protection","value":"on"}'
    expect_protection_dependency "[issue1-protection] pair returns dependency error not credentials/auth" pair '{"user":"admin","password":"fixture-not-secret"}'
    blocker "[fixture-adguard-auth] HTTP 401 auth fixture requires native ucode socket.so; host regression covers present-socket auth and guest confirms dependency error is distinct from auth"
else
    if ubus -t 5 call easywrt.protection engine '{"summary":false}' > /tmp/issue1-engine.json 2>/tmp/issue1-engine.err; then
        err=$(jget /tmp/issue1-engine.json error 2>/dev/null || true)
        [ "$err" != dependency ] && pass "[real-rpcd] easywrt.protection engine runs with present socket module" || fail "[real-rpcd] engine still reports dependency with socket module present"
    else
        fail "[real-rpcd] engine RPC failed: $(head -1 /tmp/issue1-engine.err 2>/dev/null)"
    fi
    info "[issue1-protection] socket.so present in guest; dependency-missing branch not applicable"
fi
if ubus -t 5 call easywrt.protection unpair '{}' > /tmp/issue1-unpair.json 2>/tmp/issue1-unpair.err; then
    [ "$(jget /tmp/issue1-unpair.json ok 2>/dev/null || true)" = true ] && pass "[issue1-protection] unpair works without socket.so" || fail "[issue1-protection] unpair failed: $(cat /tmp/issue1-unpair.json 2>/dev/null)"
    [ ! -e /etc/easywrt-protection/access.json ] && pass "[issue1-protection] unpair removed saved access" || fail "[issue1-protection] unpair left access.json"
    [ "$(jget /etc/easywrt/service-ownership.json services adguard mode 2>/dev/null || true)" = unknown ] && pass "[issue1-protection] unpair cleared connected ownership to unknown" || fail "[issue1-protection] unpair did not clear ownership mode"
else
    fail "[issue1-protection] unpair RPC failed: $(head -1 /tmp/issue1-unpair.err 2>/dev/null)"
fi
if [ "$socket_module_present" = 0 ]; then
    mkdir -p /usr/lib/ucode
    : > /usr/lib/ucode/socket.so
    ubus -t 5 call easywrt.protection engine '{"summary":false}' > /tmp/issue1-fake-engine.json 2>/dev/null || true
    err=$(jget /tmp/issue1-fake-engine.json error 2>/dev/null || true)
    miss=$(jget /tmp/issue1-fake-engine.json missing '*' 2>/dev/null | tr '\n' ' ')
    if [ "$err" = dependency ] && printf '%s\n' "$miss" | grep -qw ucode-mod-socket; then
        pass "[issue1-fake-socket] empty fake socket.so does not fake protection success"
    else
        fail "[issue1-fake-socket] empty fake socket.so changed engine result (error=$err missing=$miss)"
    fi
    ubus -t 5 call easywrt dependencies > /tmp/issue1-deps-fake.json 2>/dev/null || true
    fake_prot=$(jget /tmp/issue1-deps-fake.json missing protection '*' 2>/dev/null | tr '\n' ' ')
    fake_meas=$(jget /tmp/issue1-deps-fake.json missing measurements '*' 2>/dev/null | tr '\n' ' ')
    if printf '%s\n' "$fake_prot" | grep -qw ucode-mod-socket && printf '%s\n' "$fake_meas" | grep -qw ucode-mod-socket; then
        pass "[issue1-fake-socket] empty fake socket.so does not fool runtime import dependency check"
    else
        fail "[issue1-fake-socket] fake socket.so fooled dependency report (protection=$fake_prot measurements=$fake_meas)"
    fi
    rm -f /usr/lib/ucode/socket.so
fi
restore_issue1_protection_state

# Feature repair preflight through real rpcd when available; never apply a repair.
easywrt_cfg_before=""
[ -f /etc/config/easywrt ] && easywrt_cfg_before=$(sha_file /etc/config/easywrt)
expect_feature_review_blocked() {
    desc=$1; feature=$2; pattern=$3
    if ubus -t 5 call easywrt.addons feature_review "{\"feature\":\"$feature\"}" > /tmp/issue1-feature.json 2>/tmp/issue1-feature.err; then
        ok=$(jget /tmp/issue1-feature.json ok 2>/dev/null || true)
        can=$(jget /tmp/issue1-feature.json can_apply 2>/dev/null || true)
        blockers=$(jget /tmp/issue1-feature.json blockers '*' 2>/dev/null | tr '\n' ' ')
        if [ "$ok" = false ] && [ "$can" = false ] && printf '%s\n' "$blockers" | grep -Eqi "$pattern"; then
            pass "$desc ($blockers)"
        else
            fail "$desc (ok=$ok can_apply=$can blockers=$blockers)"
        fi
    else
        fail "$desc (rpc failed: $(head -1 /tmp/issue1-feature.err 2>/dev/null))"
    fi
}
expect_feature_apply_blocked() {
    desc=$1; feature=$2; pattern=$3
    if ubus -t 5 call easywrt.addons feature_apply "{\"feature\":\"$feature\",\"confirm\":true}" > /tmp/issue1-feature.json 2>/tmp/issue1-feature.err; then
        ok=$(jget /tmp/issue1-feature.json ok 2>/dev/null || true)
        why="$(jget /tmp/issue1-feature.json error 2>/dev/null || true) $(jget /tmp/issue1-feature.json reason 2>/dev/null || true) $(jget /tmp/issue1-feature.json blockers '*' 2>/dev/null | tr '\n' ' ')"
        if [ "$ok" = false ] && printf '%s\n' "$why" | grep -Eqi "$pattern"; then
            pass "$desc"
        else
            fail "$desc (ok=$ok why=$why)"
        fi
    else
        fail "$desc (rpc failed: $(head -1 /tmp/issue1-feature.err 2>/dev/null))"
    fi
}
if ubus list 2>/dev/null | grep -qx easywrt.addons; then
    if [ "$pm" = apk ]; then feed_file=/etc/apk/repositories; else feed_file=/etc/opkg/distfeeds.conf; fi
    feed_had=0
    if [ -f "$feed_file" ]; then
        cp -p "$feed_file" /tmp/issue1-feed.bak
        feed_had=1
    fi
    mkdir -p "${feed_file%/*}"
    printf 'https://downloads.openwrt.org/releases/25.12.6/packages/x86_64/base\n' > "$feed_file"
    cat_had=0
    if [ -f /etc/easywrt/addons-catalog.json ]; then
        mv /etc/easywrt/addons-catalog.json /tmp/issue1-catalog.hidden
        cat_had=1
    fi
    if ubus -t 5 call easywrt.addons feature_review '{"feature":"activity"}' > /tmp/issue1-feature.json 2>/tmp/issue1-feature.err; then
        ok=$(jget /tmp/issue1-feature.json ok 2>/dev/null || true)
        blockers=$(jget /tmp/issue1-feature.json blockers '*' 2>/dev/null | tr '\n' ' ')
        if [ "$ok" = true ] && ! printf '%s\n' "$blockers" | grep -Eqi 'catalog|metadata|signed|unavailable'; then
            pass "[real-rpcd] feature_review works without signed catalog"
        else
            fail "[real-rpcd] feature_review blocked without signed catalog (ok=$ok blockers=$blockers)"
        fi
    else
        fail "[real-rpcd] feature_review works without signed catalog (rpc failed: $(head -1 /tmp/issue1-feature.err 2>/dev/null))"
    fi
    if ubus -t 5 call easywrt.addons feature_apply '{"feature":"activity"}' > /tmp/issue1-feature.json 2>/tmp/issue1-feature.err; then
        err=$(jget /tmp/issue1-feature.json error 2>/dev/null || true)
        if [ "$err" = confirmation_required ]; then
            pass "[real-rpcd] feature_apply without confirmation is not blocked by missing catalog"
        else
            fail "[real-rpcd] feature_apply without confirmation is not blocked by missing catalog (error=$err)"
        fi
    else
        fail "[real-rpcd] feature_apply without confirmation is not blocked by missing catalog (rpc failed: $(head -1 /tmp/issue1-feature.err 2>/dev/null))"
    fi
    rm -f "$feed_file"
    expect_feature_review_blocked "[real-rpcd] feature_review blocked by missing package feeds" activity "feed"
    expect_feature_apply_blocked "[real-rpcd] feature_apply rejected by missing package feeds" activity "feed"
    : > "$feed_file"
    expect_feature_review_blocked "[real-rpcd] feature_review blocked by empty package feeds" activity "feed"
    expect_feature_apply_blocked "[real-rpcd] feature_apply rejected by empty package feeds" activity "feed"
    printf 'https://downloads.openwrt.org/releases/25.12.6/packages/x86_64/base\n' > "$feed_file"
    mkdir -p /etc/easywrt
    printf 'offline\n' > /etc/easywrt/offline
    expect_feature_review_blocked "[real-rpcd] feature_review blocked by offline marker" protection "offline"
    expect_feature_apply_blocked "[real-rpcd] feature_apply rejected by offline marker" protection "offline"
    rm -f /etc/easywrt/offline
    [ "$cat_had" = 1 ] && mv /tmp/issue1-catalog.hidden /etc/easywrt/addons-catalog.json
    if [ "$feed_had" = 1 ]; then cp -p /tmp/issue1-feed.bak "$feed_file"; else rm -f "$feed_file"; fi
    rm -f /tmp/issue1-feed.bak
    if [ -n "$easywrt_cfg_before" ]; then
        [ "$(sha_file /etc/config/easywrt)" = "$easywrt_cfg_before" ] && pass "[issue1-feature] blocked feature repair left easywrt config unchanged" || fail "[issue1-feature] blocked feature repair changed easywrt config"
    fi
else
    blocker "[real-rpcd] easywrt.addons object unavailable; feature repair preflight RPC checks could not run"
fi

# ---------------------------------------------------------------------------
scenario acl-inspection-and-real-sessions
for acl_addon in speedtest usteer adguard; do
    acl_pkg=$(addon_pkg "$acl_addon")
    if ! pkg_installed_any "$acl_pkg"; then
        if install_addon "$acl_addon"; then
            pass "[$backend_mode] reinstalled $acl_addon before ACL checks"
        else
            fail "[$backend_mode] could not install $acl_addon before ACL checks"
        fi
    fi
done
check_present "[acl] all optional ACL files installed for inspection" \
    /usr/share/rpcd/acl.d/easywrt-addons.json /usr/share/rpcd/acl.d/easywrt-protection.json \
    /usr/share/rpcd/acl.d/easywrt-profiles.json /usr/share/rpcd/acl.d/easywrt-wifi.json
if [ -f /usr/share/rpcd/acl.d/easywrt-usteer.json ]; then
    fail "[acl] unexpected separate easywrt-usteer ACL file"
else
    pass "[acl] easywrt.usteer methods are covered by easywrt-profiles ACL (no separate ACL)"
fi

acl_expect_words() {
    desc=$1; file=$2; expr=$3; shift 3
    vals=$(jsonfilter -i "$file" -e "$expr" 2>/dev/null | tr '\n' ' ')
    for word in "$@"; do
        if ! printf '%s\n' "$vals" | grep -qw "$word"; then
            fail "$desc missing $word (got: $vals)"
            return
        fi
    done
    pass "$desc"
}
acl_expect_not_words() {
    desc=$1; file=$2; expr=$3; shift 3
    vals=$(jsonfilter -i "$file" -e "$expr" 2>/dev/null | tr '\n' ' ')
    for word in "$@"; do
        if printf '%s\n' "$vals" | grep -qw "$word"; then
            fail "$desc unexpectedly contains $word"
            return
        fi
    done
    pass "$desc"
}
ADDON_ACL=/usr/share/rpcd/acl.d/easywrt-addons.json
PROT_ACL=/usr/share/rpcd/acl.d/easywrt-protection.json
PROF_ACL=/usr/share/rpcd/acl.d/easywrt-profiles.json
acl_expect_words "[acl] easywrt-addons read grants inventory/review/onboarding" "$ADDON_ACL" '@["easywrt-addons"].read.ubus["easywrt.addons"][*]' inventory review onboarding job_status adguard_service_state feature_review
acl_expect_not_words "[acl] easywrt-addons read excludes mutations and generic lifecycle" "$ADDON_ACL" '@["easywrt-addons"].read.ubus["easywrt.addons"][*]' apply mode_apply service_apply service_state service_review onboarding_save feature_apply
acl_expect_words "[acl] easywrt-addons write grants apply/onboarding_save" "$ADDON_ACL" '@["easywrt-addons"].write.ubus["easywrt.addons"][*]' apply mode_apply onboarding_save feature_apply
acl_expect_not_words "[acl] easywrt-addons write excludes read methods" "$ADDON_ACL" '@["easywrt-addons"].write.ubus["easywrt.addons"][*]' inventory review mode_review service_state service_review onboarding job_status service_apply feature_review
acl_expect_words "[acl] easywrt-protection read grants engine" "$PROT_ACL" '@["easywrt-protection"].read.ubus["easywrt.protection"][*]' engine
acl_expect_words "[acl] easywrt-protection read grants scoped AdGuard lifecycle" "$PROT_ACL" '@["easywrt-protection"].read.ubus["easywrt.addons"][*]' adguard_service_state adguard_service_review adguard_job_status
acl_expect_words "[acl] easywrt-protection write grants scoped AdGuard apply" "$PROT_ACL" '@["easywrt-protection"].write.ubus["easywrt.addons"][*]' adguard_service_apply
acl_expect_not_words "[acl] easywrt-protection excludes generic or uSteer lifecycle writes" "$PROT_ACL" '@["easywrt-protection"].write.ubus["easywrt.addons"][*]' service_apply usteer_service_apply
acl_expect_not_words "[acl] easywrt-protection read excludes writes" "$PROT_ACL" '@["easywrt-protection"].read.ubus["easywrt.protection"][*]' pair configure toggle snapshot unpair
acl_expect_words "[acl] easywrt-protection write grants explicit mutations" "$PROT_ACL" '@["easywrt-protection"].write.ubus["easywrt.protection"][*]' snapshot configure toggle pair unpair
if grep -q 'easywrt-adguard-account\|"file"' "$PROT_ACL"; then
    fail "[acl] easywrt-protection still grants direct helper exec"
else
    pass "[acl] easywrt-protection excludes direct helper exec grants"
fi
acl_expect_words "[acl] easywrt-profiles read grants usteer reads and status/roams" "$PROF_ACL" '@["easywrt-profiles"].read.ubus["usteer"][*]' local_info remote_info get_clients get_config
acl_expect_words "[acl] easywrt-profiles read grants easywrt.usteer status/roams" "$PROF_ACL" '@["easywrt-profiles"].read.ubus["easywrt.usteer"][*]' status roams
acl_expect_words "[acl] easywrt-profiles read grants uci wireless/usteer" "$PROF_ACL" '@["easywrt-profiles"].read.uci[*]' wireless usteer
acl_expect_words "[acl] easywrt-profiles read grants addons lifecycle status" "$PROF_ACL" '@["easywrt-profiles"].read.ubus["easywrt.addons"][*]' usteer_service_state usteer_service_review usteer_job_status
acl_expect_words "[acl] easywrt-profiles write grants addons lifecycle apply" "$PROF_ACL" '@["easywrt-profiles"].write.ubus["easywrt.addons"][*]' usteer_service_apply
acl_expect_not_words "[acl] easywrt-profiles excludes generic or AdGuard lifecycle" "$PROF_ACL" '@["easywrt-profiles"].write.ubus["easywrt.addons"][*]' service_apply adguard_service_apply
acl_expect_not_words "[acl] easywrt-profiles read excludes generic or AdGuard lifecycle" "$PROF_ACL" '@["easywrt-profiles"].read.ubus["easywrt.addons"][*]' service_state service_review job_status adguard_service_state adguard_service_review adguard_job_status
acl_expect_not_words "[acl] easywrt-profiles excludes direct uci write" "$PROF_ACL" '@["easywrt-profiles"].write.uci[*]' wireless usteer
acl_expect_not_words "[acl] easywrt-profiles excludes AP controller object" "$PROF_ACL" '@["easywrt-profiles"].read.ubus[*]' easywrt.aps
acl_expect_words "[acl] easywrt-wifi read/write ACL exists with least privilege" /usr/share/rpcd/acl.d/easywrt-wifi.json '@["easywrt-wifi"].read.ubus["network.wireless"][*]' status
acl_expect_words "[acl] easywrt-wifi write grants only wireless uci/scan" /usr/share/rpcd/acl.d/easywrt-wifi.json '@["easywrt-wifi"].write.uci[*]' wireless

# Real rpcd session + HTTP /ubus ACL enforcement using disposable test logins.
cp -p /etc/config/rpcd /tmp/rpcd.config.bak
cat >> /etc/config/rpcd <<'EOF'

config login 'lifecycle_viewer_addons'
	option username 'lifecycle_viewer_addons'
	option password '$p$root'
	list read 'easywrt-addons'

config login 'lifecycle_viewer_protection'
	option username 'lifecycle_viewer_protection'
	option password '$p$root'
	list read 'easywrt-protection'

config login 'lifecycle_viewer_profiles'
	option username 'lifecycle_viewer_profiles'
	option password '$p$root'
	list read 'easywrt-profiles'
EOF
rpcd_restart || true
http_ubus() {
    sid=$1; obj=$2; meth=$3; args=${4:-'{}'}
    body="{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"call\",\"params\":[\"$sid\",\"$obj\",\"$meth\",$args]}"
    rm -f /tmp/ubus-http.out || return 2
    wget -q -O /tmp/ubus-http.out --header='Content-Type: application/json' --post-data "$body" http://127.0.0.1/ubus >/dev/null 2>&1
    [ -s /tmp/ubus-http.out ] || return 2
    if grep -q 'Access denied' /tmp/ubus-http.out; then
        return 1
    fi
    if [ "$(jsonfilter -i /tmp/ubus-http.out -e '@.result[0]' 2>/dev/null)" = 0 ]; then
        return 0
    fi
    return 2
}
session_login() {
    ubus call session login "{\"username\":\"$1\",\"password\":\"x\"}" > /tmp/login.json 2>/dev/null || return 1
    jget /tmp/login.json ubus_rpc_session
}
expect_http() {
    desc=$1; want=$2; sid=$3; obj=$4; meth=$5; args=${6:-'{}'}
    http_ubus "$sid" "$obj" "$meth" "$args"
    rc=$?
    case "$want:$rc" in
        allowed:0) pass "$desc" ;;
        denied:1) pass "$desc" ;;
        *) fail "$desc (want=$want rc=$rc)" ;;
    esac
}
protection_http=0
ubus list 2>/dev/null | grep -qx easywrt.protection && protection_http=1
if [ -x /usr/sbin/uhttpd ] || ps w 2>/dev/null | grep -q '[u]httpd'; then
    zero=00000000000000000000000000000000
    expect_http "[real-acl] no-session inventory denied" denied "$zero" easywrt.addons inventory '{}'
    expect_http "[real-acl] no-session feature_review denied" denied "$zero" easywrt.addons feature_review '{"feature":"activity"}'
    expect_http "[real-acl] no-session usteer status denied" denied "$zero" easywrt.usteer status '{}'
    if [ "$protection_http" = 1 ]; then
        expect_http "[real-acl] no-session protection engine denied" denied "$zero" easywrt.protection engine '{"summary":false}'
    fi
    ubus call session create '{"timeout":60}' > /tmp/create.json 2>/dev/null || true
    noacl=$(jget /tmp/create.json ubus_rpc_session || true)
    if [ -n "$noacl" ]; then
        expect_http "[real-acl] no-ACL session inventory denied" denied "$noacl" easywrt.addons inventory '{}'
        expect_http "[real-acl] no-ACL session feature_review denied" denied "$noacl" easywrt.addons feature_review '{"feature":"activity"}'
        expect_http "[real-acl] no-ACL session usteer status denied" denied "$noacl" easywrt.usteer status '{}'
        if [ "$protection_http" = 1 ]; then
            expect_http "[real-acl] no-ACL session protection engine denied" denied "$noacl" easywrt.protection engine '{"summary":false}'
        fi
    else
        skip "[real-acl] no-ACL session creation unavailable"
    fi
    addons_sid=$(session_login lifecycle_viewer_addons || true)
    if [ -n "$addons_sid" ]; then
        acl_expect_words "[real-acl] addons viewer session resolves read-only easywrt.addons ACL" /tmp/login.json '@.acls.ubus["easywrt.addons"][*]' inventory review onboarding
        acl_expect_not_words "[real-acl] addons viewer session excludes addons write methods" /tmp/login.json '@.acls.ubus["easywrt.addons"][*]' apply onboarding_save
        expect_http "[real-acl] read-only addons viewer reads inventory" allowed "$addons_sid" easywrt.addons inventory '{}'
        expect_http "[real-acl] read-only addons viewer reads review" allowed "$addons_sid" easywrt.addons review '{"ids":["speedtest"]}'
        expect_http "[real-acl] read-only addons viewer reads feature_review" allowed "$addons_sid" easywrt.addons feature_review '{"feature":"activity"}'
        expect_http "[real-acl] read-only addons viewer cannot feature_apply" denied "$addons_sid" easywrt.addons feature_apply '{"feature":"activity","confirm":true}'
        expect_http "[real-acl] read-only addons viewer cannot apply" denied "$addons_sid" easywrt.addons apply '{"ids":["speedtest"],"confirm":true}'
        expect_http "[real-acl] read-only addons viewer cannot save onboarding" denied "$addons_sid" easywrt.addons onboarding_save '{"state":"complete"}'
        expect_http "[real-acl] addons viewer cannot read usteer status" denied "$addons_sid" easywrt.usteer status '{}'
        if [ "$protection_http" = 1 ]; then
            expect_http "[real-acl] addons viewer cannot read protection" denied "$addons_sid" easywrt.protection engine '{"summary":false}'
        fi
    else
        fail "[real-acl] addons viewer login failed"
    fi
    prot_sid=$(session_login lifecycle_viewer_protection || true)
    if [ -n "$prot_sid" ]; then
        acl_expect_words "[real-acl] protection viewer session resolves engine read ACL" /tmp/login.json '@.acls.ubus["easywrt.protection"][*]' engine
        acl_expect_not_words "[real-acl] protection viewer session excludes protection writes" /tmp/login.json '@.acls.ubus["easywrt.protection"][*]' snapshot configure toggle pair unpair
        if [ "$protection_http" = 1 ]; then
            expect_http "[real-acl] read-only protection viewer reads engine" allowed "$prot_sid" easywrt.protection engine '{"summary":false}'
            expect_http "[real-acl] read-only protection viewer cannot toggle" denied "$prot_sid" easywrt.protection toggle '{"enabled":false}'
        else
            fail "[real-acl] protection viewer HTTP checks failed because easywrt.protection object is unavailable"
        fi
        expect_http "[real-acl] protection viewer cannot read addons" denied "$prot_sid" easywrt.addons inventory '{}'
        expect_http "[real-acl] protection viewer cannot feature_review" denied "$prot_sid" easywrt.addons feature_review '{"feature":"activity"}'
        expect_http "[real-acl] protection viewer cannot feature_apply" denied "$prot_sid" easywrt.addons feature_apply '{"feature":"activity","confirm":true}'
        expect_http "[real-acl] protection viewer cannot mutate uSteer lifecycle" denied "$prot_sid" easywrt.addons usteer_service_apply '{"action":"connect","choice":"connect","options":{},"confirm":false}'
        expect_http "[real-acl] protection viewer cannot read usteer status" denied "$prot_sid" easywrt.usteer status '{}'
    else
        fail "[real-acl] protection viewer login failed"
    fi
    prof_sid=$(session_login lifecycle_viewer_profiles || true)
    if [ -n "$prof_sid" ]; then
        acl_expect_words "[real-acl] profiles viewer session resolves easywrt.usteer reads" /tmp/login.json '@.acls.ubus["easywrt.usteer"][*]' status roams
        acl_expect_words "[real-acl] profiles viewer session resolves usteer reads" /tmp/login.json '@.acls.ubus["usteer"][*]' local_info remote_info get_clients get_config
        expect_http "[real-acl] read-only profiles viewer reads easywrt.usteer status" allowed "$prof_sid" easywrt.usteer status '{}'
        expect_http "[real-acl] read-only profiles viewer reads easywrt.usteer roams" allowed "$prof_sid" easywrt.usteer roams '{}'
        expect_http "[real-acl] profiles viewer cannot read addons" denied "$prof_sid" easywrt.addons inventory '{}'
        expect_http "[real-acl] profiles viewer cannot feature_review" denied "$prof_sid" easywrt.addons feature_review '{"feature":"activity"}'
        expect_http "[real-acl] profiles viewer cannot feature_apply" denied "$prof_sid" easywrt.addons feature_apply '{"feature":"activity","confirm":true}'
        expect_http "[real-acl] profiles viewer cannot mutate AdGuard lifecycle" denied "$prof_sid" easywrt.addons adguard_service_apply '{"action":"connect","choice":"connect","options":{},"confirm":false}'
        if [ "$protection_http" = 1 ]; then
            expect_http "[real-acl] profiles viewer cannot write protection" denied "$prof_sid" easywrt.protection toggle '{"enabled":false}'
        else
            fail "[real-acl] profiles viewer protection HTTP denial failed (object unavailable)"
        fi
    else
        fail "[real-acl] profiles viewer login failed"
    fi
    root_sid=$(session_login root || true)
    if [ -n "$root_sid" ]; then
        expect_http "[real-acl] root session reads inventory" allowed "$root_sid" easywrt.addons inventory '{}'
        expect_http "[real-acl] root session reads feature_review" allowed "$root_sid" easywrt.addons feature_review '{"feature":"activity"}'
        expect_http "[real-acl] root session passes addons write ACL (unconfirmed apply is no-op)" allowed "$root_sid" easywrt.addons apply '{"ids":["speedtest"]}'
        expect_http "[real-acl] root session reads usteer status" allowed "$root_sid" easywrt.usteer status '{}'
        if [ "$protection_http" = 1 ]; then
            expect_http "[real-acl] root session reads protection engine" allowed "$root_sid" easywrt.protection engine '{"summary":false}'
        else
            fail "[real-acl] root protection engine HTTP check failed (object unavailable)"
        fi
    else
        fail "[real-acl] root session login failed"
    fi
    pkg_installed_any easywrt-addon-speedtest && pass "[real-acl] unconfirmed root apply through HTTP left Speed Test installed" || fail "[real-acl] HTTP ACL check mutated package"
else
    skip "[real-acl] uhttpd unavailable; ACL inspection only"
fi
cp -p /tmp/rpcd.config.bak /etc/config/rpcd
rpcd_restart || true

# ---------------------------------------------------------------------------
scenario restart-persistence
# Onboarding save/read through real RPC while all add-ons are installed.
if [ "$backend_ready" = 1 ]; then
    rpc_call onboarding_save '{"state":"in_progress","step":4,"mode":"single","addons":["speedtest"]}'
    [ "$(rpc_field ok || true)" = true ] && pass "[$backend_mode] onboarding_save persisted in_progress draft" || fail "[$backend_mode] onboarding_save failed: $(cat /tmp/rpc.json | tr '\n' ' ')"
    [ "$(uci -q get easywrt.onboarding.state 2>/dev/null || true)" = in_progress ] && pass "[uci] onboarding state is in_progress" || fail "[uci] onboarding state not saved"
    [ "$(uci -q get easywrt.onboarding.step 2>/dev/null || true)" = 4 ] && pass "[uci] onboarding step persisted" || fail "[uci] onboarding step not saved"
    rpc_call onboarding '{}'
    [ "$(rpc_field state || true)" = in_progress ] && [ "$(rpc_field mode || true)" = single ] && pass "[$backend_mode] onboarding RPC reads saved draft" || fail "[$backend_mode] onboarding RPC draft mismatch"
fi
PKG_BEFORE=$(for p in luci-theme-easywrt easywrt-wifi easywrt-multiap easywrt-addon-speedtest easywrt-addon-usteer easywrt-addon-adguard easywrt-pilot-catalog; do
    if pkg_installed "$p" "$version"; then echo "$p=$version"; else echo "$p=MISSING"; fi
done)
sha256sum /etc/config/easywrt /etc/config/cortex-speedtest /etc/adguardhome/adguardhome.yaml /etc/config/usteer /etc/init.d/adguardhome /etc/init.d/usteer /usr/share/rpcd/ucode/easywrt-addons.uc /usr/share/rpcd/ucode/easywrt-usteer.uc /usr/share/rpcd/ucode/easywrt-protection.uc /usr/share/luci/menu.d/easywrt-adguard.json /usr/share/luci/menu.d/easywrt-usteer.json > /tmp/persist.sha 2>/dev/null || true
UCI_BEFORE="$(uci -q get easywrt.onboarding.state 2>/dev/null || true)|$(uci -q get easywrt.onboarding.step 2>/dev/null || true)|$(uci -q get easywrt.onboarding.mode 2>/dev/null || true)|$(uci -q get luci.main.mediaurlbase 2>/dev/null || true)"
rpcd_reload || true
PKG_RELOAD=$(for p in luci-theme-easywrt easywrt-wifi easywrt-multiap easywrt-addon-speedtest easywrt-addon-usteer easywrt-addon-adguard easywrt-pilot-catalog; do
    if pkg_installed "$p" "$version"; then echo "$p=$version"; else echo "$p=MISSING"; fi
done)
[ "$PKG_RELOAD" = "$PKG_BEFORE" ] && pass "[same-guest-rpcd-reload] package DB persisted across rpcd reload" || fail "[same-guest-rpcd-reload] package DB changed"
sha256sum -c /tmp/persist.sha >/tmp/persist-check.log 2>&1 && pass "[same-guest-rpcd-reload] files/config persisted across rpcd reload" || fail "[same-guest-rpcd-reload] files changed: $(cat /tmp/persist-check.log | tr '\n' ' ')"
[ "$(uci -q get easywrt.onboarding.state 2>/dev/null || true)|$(uci -q get easywrt.onboarding.step 2>/dev/null || true)|$(uci -q get easywrt.onboarding.mode 2>/dev/null || true)|$(uci -q get luci.main.mediaurlbase 2>/dev/null || true)" = "$UCI_BEFORE" ] && pass "[same-guest-rpcd-reload] UCI/onboarding state persisted across rpcd reload" || fail "[same-guest-rpcd-reload] UCI state changed"
rpcd_restart || true
PKG_AFTER=$(for p in luci-theme-easywrt easywrt-wifi easywrt-multiap easywrt-addon-speedtest easywrt-addon-usteer easywrt-addon-adguard easywrt-pilot-catalog; do
    if pkg_installed "$p" "$version"; then echo "$p=$version"; else echo "$p=MISSING"; fi
done)
[ "$PKG_AFTER" = "$PKG_BEFORE" ] && pass "[same-guest-rpcd-restart] package DB persisted across rpcd restart" || fail "[same-guest-rpcd-restart] package DB changed"
sha256sum -c /tmp/persist.sha >/tmp/persist-check.log 2>&1 && pass "[same-guest-rpcd-restart] files/config persisted across rpcd restart" || fail "[same-guest-rpcd-restart] files changed: $(cat /tmp/persist-check.log | tr '\n' ' ')"
[ "$(uci -q get easywrt.onboarding.state 2>/dev/null || true)|$(uci -q get easywrt.onboarding.step 2>/dev/null || true)|$(uci -q get easywrt.onboarding.mode 2>/dev/null || true)|$(uci -q get luci.main.mediaurlbase 2>/dev/null || true)" = "$UCI_BEFORE" ] && pass "[same-guest-rpcd-restart] UCI/onboarding state persisted across rpcd restart" || fail "[same-guest-rpcd-restart] UCI state changed"
if [ "$backend_ready" = 1 ]; then
    inventory
    [ "$(inv_field speedtest installed || true)" = true ] && [ "$(inv_field usteer installed || true)" = true ] && [ "$(inv_field adguard installed || true)" = true ] && pass "[same-guest-rpcd-restart] inventory still sees Speed Test, uSteer and AdGuard installed" || fail "[same-guest-rpcd-restart] inventory lost installed add-ons"
    rpc_call onboarding '{}'
    [ "$(rpc_field state || true)" = in_progress ] && [ "$(rpc_field step || true)" = 4 ] && pass "[same-guest-rpcd-restart] onboarding RPC draft survived restart" || fail "[same-guest-rpcd-restart] onboarding RPC draft lost"
    rpc_call onboarding_save '{"state":"complete"}'
    [ "$(rpc_field ok || true)" = true ] && pass "[$backend_mode] onboarding_save complete persisted" || fail "[$backend_mode] onboarding_save complete failed"
fi
[ -d "/proc/$ADG_PID" ] && [ -d "/proc/$UST_PID" ] && pass "[same-guest-rpcd-restart] external fixture services kept running across rpcd restart" || fail "[same-guest-rpcd-restart] fixture service stopped"
info "restart persistence verified in same guest via rpcd reload/restart; real reboot/persistent-disk persistence is not possible in this initramfs guest"

# ---------------------------------------------------------------------------
scenario final-addon-removals
# Speed Test: active guard and partial integration files, then remove.
if [ "$backend_ready" = 1 ] && [ "$backend_catalog_ok" = 1 ]; then
    mkdir -p /tmp/cortex-speedtest
    printf '#!/bin/sh\nsleep 300\n' > /tmp/cortex-speedtest-fixture
    chmod 755 /tmp/cortex-speedtest-fixture
    /tmp/cortex-speedtest-fixture >/dev/null 2>&1 &
    SPEEDTEST_FIXTURE_PID=$!
    printf '%s\n' "$SPEEDTEST_FIXTURE_PID" > /tmp/cortex-speedtest/pid
    printf '{"state":"running"}\n' > /tmp/cortex-speedtest/status.json
    inventory
    [ "$(inv_field speedtest can_remove || true)" = false ] && pass "[$backend_mode] final active Speed Test guard hides can_remove" || fail "[$backend_mode] final active Speed Test guard failed"
    if [ "$(addon_supported speedtest)" = 1 ]; then
        rpc_call apply '{"ids":["speedtest"],"operation":"remove","confirm":true}'
        [ "$(rpc_field ok || true)" = false ] && pass "[rpc] final active Speed Test remove refused" || fail "[rpc] final active Speed Test remove unexpectedly succeeded"
    fi
    [ -n "${SPEEDTEST_FIXTURE_PID:-}" ] && kill "$SPEEDTEST_FIXTURE_PID" 2>/dev/null || :
    rm -rf /tmp/cortex-speedtest /tmp/cortex-speedtest-fixture
fi
# Fixture: keep a backup of one integration file so a refused signed removal
# can restore the installed package before normal removal.
mv /usr/share/ucode/cortex/speedtest.uc /tmp/speedtest.uc.partial
restore_speedtest_partial() {
    if [ -f /tmp/speedtest.uc.partial ] && [ ! -e /usr/share/ucode/cortex/speedtest.uc ]; then
        mv /tmp/speedtest.uc.partial /usr/share/ucode/cortex/speedtest.uc
    fi
}
partial_blocked=0
if [ "$backend_ready" = 1 ]; then
    inventory
    st=$(inv_field speedtest installed || true)
    act=$(inv_field speedtest action || true)
    state=$(inv_field speedtest state || true)
    reason=$(inv_field speedtest reason || true)
    [ "$st" = true ] && [ "$act" = unavailable ] && printf '%s' "$reason" | grep -qi 'integration' && pass "[$backend_mode] partial Speed Test files report installed with incomplete integration (state=$state)" || fail "[$backend_mode] partial Speed Test state not detected (installed=$st action=$act state=$state reason=$reason)"
    if [ "$(addon_supported speedtest)" = 1 ]; then
        rpc_call review '{"ids":["speedtest"],"operation":"remove"}'
        if [ "$(rpc_field can_apply || true)" = false ]; then
            partial_blocked=1
            pass "[rpc] partial Speed Test files block remove review ($(rpc_field reason || true))"
            rpc_call apply '{"ids":["speedtest"],"operation":"remove","confirm":true}'
            [ "$(rpc_field ok || true)" = false ] && pass "[rpc] partial Speed Test files reject remove apply" || fail "[rpc] partial Speed Test remove apply unexpectedly succeeded"
            pkg_installed_any easywrt-addon-speedtest && pass "[rpc] partial Speed Test refusal kept package installed" || fail "[rpc] partial Speed Test refusal removed package"
        else
            pass "[rpc] partial Speed Test review allows cleanup removal"
        fi
    fi
fi
if [ "$partial_blocked" = 1 ]; then
    config_before_repair=$(sha_file /etc/config/cortex-speedtest)
    if apply_addon_op speedtest repair true &&
        cmp -s /tmp/speedtest.uc.partial /usr/share/ucode/cortex/speedtest.uc &&
        pkg_installed easywrt-addon-speedtest "$version" &&
        [ -n "$config_before_repair" ] && [ "$(sha_file /etc/config/cortex-speedtest)" = "$config_before_repair" ]; then
        pass "[rpc] same-version repair restored the missing Speed Test file and preserved settings"
    else
        fail "[rpc] same-version Speed Test repair failed: $(cat /tmp/rpc.json 2>/dev/null)"
    fi
    restore_speedtest_partial
    if remove_addon speedtest; then
        pass "[$(addon_mode_label speedtest)] Speed Test remove succeeded after restoring integration file"
    else
        fail "[$(addon_mode_label speedtest)] Speed Test remove failed after restoring integration file: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
    fi
else
    if remove_addon speedtest; then
        pass "[$(addon_mode_label speedtest)] Speed Test remove succeeded with partial integration files"
        rm -f /tmp/speedtest.uc.partial
    else
        fail "[$(addon_mode_label speedtest)] Speed Test remove failed with partial integration files: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
        restore_speedtest_partial
    fi
fi
pkg_installed_any easywrt-addon-speedtest && fail "[final] Speed Test still installed" || pass "[final] Speed Test package removed"
check_absent "[final] Speed Test integration files removed" $SPEEDTEST_REMOVE_FILES
[ -f /etc/config/cortex-speedtest ] && pass "[final] Speed Test config preserved after remove" || fail "[final] Speed Test config lost after remove"

# Fixture-only native hook check: after the signed RPC refusal above, the
# native package manager still permits removing a package with one integration
# file missing. Execute that permitted partial removal and keep the config.
if install_addon speedtest; then
    mv /usr/share/ucode/cortex/speedtest.uc /tmp/speedtest.uc.partial
    if native_remove easywrt-addon-speedtest; then
        pass "[native-hook-fixture] Speed Test partial integration removal executed"
        rm -f /tmp/speedtest.uc.partial
    else
        fail "[native-hook-fixture] Speed Test partial integration removal failed: $(tail -3 /tmp/pkg.log | tr '\n' ' ')"
        restore_speedtest_partial
    fi
else
    fail "[native-hook-fixture] could not reinstall Speed Test for partial removal fixture: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
fi
pkg_installed_any easywrt-addon-speedtest && fail "[native-hook-fixture] Speed Test still installed after partial removal" || pass "[native-hook-fixture] Speed Test package removed with partial integration files"
check_absent "[native-hook-fixture] Speed Test remaining integration files removed" $SPEEDTEST_REMOVE_FILES
[ -f /etc/config/cortex-speedtest ] && pass "[native-hook-fixture] Speed Test config preserved after partial removal" || fail "[native-hook-fixture] Speed Test config lost after partial removal"

# uSteer final removal leaves running external fixture service/config untouched.
if remove_addon usteer; then
    pass "[$(addon_mode_label usteer)] uSteer final remove succeeded with running external service"
else
    fail "[$(addon_mode_label usteer)] uSteer final remove failed: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
fi
pkg_installed_any easywrt-addon-usteer && fail "[final] uSteer still installed" || pass "[final] uSteer package removed"
check_absent "[final] uSteer integration files removed" $USTEER_FILES
[ "$(sha_file /etc/config/usteer)" = "$UST_CFG_HASH" ] && [ "$(sha_file /etc/init.d/usteer)" = "$UST_INIT_HASH" ] && pass "[final] uSteer removal left external config/init untouched" || fail "[final] uSteer removal changed external config/init"
ubus call service list '{"name":"usteer"}' > /tmp/ust-service.final 2>/dev/null || true
grep -Eq '"running":[[:space:]]*true' /tmp/ust-service.final && [ -d "/proc/$UST_PID" ] && pass "[final] uSteer removal left external service running" || fail "[final] uSteer removal stopped external service"
/etc/init.d/usteer stop >/dev/null 2>&1 || true
/etc/init.d/usteer disable >/dev/null 2>&1 || true
rm -f /etc/config/usteer /etc/init.d/usteer /tmp/usteer-init-calls.log /tmp/ust-service.*
rm -f /etc/rc.d/S95usteer /etc/rc.d/S99usteer 2>/dev/null || true

# AdGuard final removal leaves running external fixture service/config untouched.
if remove_addon adguard; then
    pass "[$(addon_mode_label adguard)] AdGuard final remove succeeded with safe external service/config"
else
    fail "[$(addon_mode_label adguard)] AdGuard final remove failed: $(cat /tmp/rpc.json 2>/dev/null | tr '\n' ' ')"
fi
pkg_installed_any easywrt-addon-adguard && fail "[final] AdGuard still installed" || pass "[final] AdGuard package removed"
check_absent "[final] AdGuard integration files removed" $ADGUARD_FILES
[ "$(sha_file /etc/adguardhome/adguardhome.yaml)" = "$ADG_CFG_HASH" ] && [ "$(sha_file /etc/init.d/adguardhome)" = "$ADG_INIT_HASH" ] && pass "[final] AdGuard removal left external config/DNS/init untouched" || fail "[final] AdGuard removal changed external config/init"
ubus call service list '{"name":"adguardhome"}' > /tmp/agh-service.final 2>/dev/null || true
grep -Eq '"running":[[:space:]]*true' /tmp/agh-service.final && [ -d "/proc/$ADG_PID" ] && pass "[final] AdGuard removal left external service running" || fail "[final] AdGuard removal stopped external service"
/etc/init.d/adguardhome stop >/dev/null 2>&1 || true
/etc/init.d/adguardhome disable >/dev/null 2>&1 || true
rm -rf /etc/adguardhome /etc/init.d/adguardhome /etc/easywrt-protection /tmp/adguard-init-calls.log /tmp/agh-service.* /tmp/agh.yaml.good /tmp/agh-engine.json
rm -f /etc/rc.d/S95adguardhome /etc/rc.d/S99adguardhome 2>/dev/null || true

# Core/catalog/Wi-Fi/Multi AP remain; onboarding complete remains.
pkg_installed luci-theme-easywrt "$version" && pass "[final] core package remains installed" || fail "[final] core package lost"
pkg_installed easywrt-wifi "$version" && pkg_installed easywrt-multiap "$version" && pass "[final] Wi-Fi and Multi AP packages remain installed" || fail "[final] Wi-Fi/Multi AP package lost"
pkg_installed easywrt-pilot-catalog "$version" && pass "[final] catalog package remains installed" || fail "[final] catalog package lost"
[ "$(uci -q get easywrt.onboarding.state 2>/dev/null || true)" = complete ] && pass "[final] onboarding state complete remains" || fail "[final] onboarding state lost"
[ "$(uci -q get luci.main.mediaurlbase 2>/dev/null || true)" = /luci-static/easywrt ] && pass "[final] EasyWRT theme remains active" || fail "[final] theme lost"

echo "LIFECYCLE_SUMMARY pass=$pass_count fail=$fail_count skip=$skip_count blockers=$blocker_count"
if [ "$fail_count" -ne 0 ]; then
    exit 1
fi
trap - EXIT
echo EASYWRT_PASS EASYWRT_LIFECYCLE_PASS
