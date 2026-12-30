#!/bin/sh
# Opt-in local preflight/staging helper for the split pilot packages.
# Verifies a signed compatible artifact set before any target mutation.
# Usage:
#   stage-install.sh preflight --artifacts DIR --mode core|full [--pm apk|opkg] [--bundled FILE]
#   stage-install.sh stage --artifacts DIR --stage DIR --mode core|full [--pm apk|opkg] [--bundled FILE]
#   stage-install.sh apply --stage DIR --confirm [--pm apk|opkg] [--downgrade]
#   stage-install.sh rollback --stage DIR --confirm [--pm apk|opkg]
#   stage-install.sh rollback-bundled --stage DIR --confirm [--pm apk|opkg]
# --bundled records a guarded migration source and its rollback package.
# Never run against a production router. EASYWRT_ROOT is for isolated tests.
set -eu

ROOT=${EASYWRT_ROOT:-}
PM=${EASYWRT_PM:-}
ACTION=
ARTIFACTS=
STAGE=
MODE=core
CONFIRM=0
DOWNGRADE=0
BUNDLED=
BUNDLED_VER=
BUNDLED_SHA=
WORK=
STAGE_TMP=
TRANS=
TRANS_ACTIVE=0
EXT=

say() { echo "EasyWRT: $*" >&2; }
fail() { say "$*"; exit 1; }
abort_transaction() {
    if [ "${TRANS_ACTIVE:-0}" = 1 ] && [ -n "${TRANS:-}" ] && [ -d "$TRANS" ]; then
        if restore_transaction_state "$TRANS" >/dev/null 2>&1; then
            if cleanup_generated_sidecars "$TRANS" >/dev/null 2>&1; then
                rm -rf "$TRANS" 2>/dev/null || :
            fi
        fi
    fi
    TRANS_ACTIVE=0
}
cleanup() {
    abort_transaction
    if [ -n "${WORK:-}" ]; then rm -rf "$WORK"; fi
    if [ -n "${STAGE_TMP:-}" ]; then rm -rf "$STAGE_TMP"; fi
    return 0
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

usage() {
    sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//' >&2
    exit 2
}

resolve_pm() {
    if [ -z "${PM:-}" ]; then
        if command -v apk >/dev/null 2>&1 && apk info -e luci-base >/dev/null 2>&1; then
            PM=apk
        elif command -v opkg >/dev/null 2>&1; then
            PM=opkg
        else
            fail 'cannot detect package manager; pass --pm apk|opkg'
        fi
    fi
    case "$PM" in
        apk) EXT=apk ;;
        opkg) EXT=ipk ;;
        *) fail "unsupported package manager: $PM" ;;
    esac
}

installed() {
    if [ "$PM" = apk ]; then
        apk info -e "$1" >/dev/null 2>&1
    else
        opkg status "$1" 2>/dev/null | grep -q '^Status: .* installed$'
    fi
}

installed_at() {
    if [ "$PM" = apk ]; then
        apk info -e "$1=$2" >/dev/null 2>&1
    else
        opkg status "$1" 2>/dev/null | grep -Fx "Version: $2" >/dev/null
    fi
}

any_easywrt_installed() {
    for pkg in luci-theme-easywrt easywrt-wifi easywrt-multiap \
        easywrt-addon-speedtest easywrt-addon-adguard \
        easywrt-addon-usteer easywrt-pilot-catalog \
        easywrt-addon-traffic easywrt-addon-latency easywrt-addon-clientid \
        easywrt-addon-chanai easywrt-addon-dns-activity easywrt-addon-history \
        easywrt-addon-analytics easywrt-addon-cloud easywrt-addon-storage easywrt-addon-sqm easywrt-addon-parental; do
        installed "$pkg" && return 0
    done
    return 1
}

classify_state() {
    if any_easywrt_installed; then
        echo upgrade
    elif [ -e "$ROOT/etc/config/easywrt" ] || [ -e "$ROOT/etc/easywrt" ] ||
        [ -e "$ROOT/etc/cortex" ] || [ -e "$ROOT/etc/easywrt-aps" ]; then
        echo restored
    else
        echo fresh
    fi
}

key_package() {
    case "$1" in
        speedtest) echo easywrt-addon-speedtest ;;
        adguard) echo easywrt-addon-adguard ;;
        usteer) echo easywrt-addon-usteer ;;
        wifi) echo easywrt-wifi ;;
        multiap) echo easywrt-multiap ;;
        traffic) echo easywrt-addon-traffic ;;
        latency) echo easywrt-addon-latency ;;
        clientid) echo easywrt-addon-clientid ;;
        chanai) echo easywrt-addon-chanai ;;
        dns-activity) echo easywrt-addon-dns-activity ;;
        history) echo easywrt-addon-history ;;
        analytics) echo easywrt-addon-analytics ;;
        cloud) echo easywrt-addon-cloud ;;
        storage) echo easywrt-addon-storage ;;
        sqm) echo easywrt-addon-sqm ;;
        parental) echo easywrt-addon-parental ;;
        *) fail "unknown catalog key: $1" ;;
    esac
}

catval() {
    jsonfilter -i "$1" -e "$2"
}

set_catalog_pkg() {
    dir=$1
    if [ "$PM" = apk ]; then
        set -- "$dir"/easywrt-pilot-catalog-*.apk
    else
        set -- "$dir"/easywrt-pilot-catalog_*_all.ipk
    fi
    if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
        fail "missing or ambiguous catalog package in $dir"
    fi
    CATALOG_PKG=$1
}

extract_catalog() {
    dest=$1
    rm -rf "$dest"
    mkdir -p "$dest"
    if [ "$PM" = apk ]; then
        apk --allow-untrusted extract --destination "$dest" "$CATALOG_PKG" \
            >/dev/null 2>&1 || fail "cannot extract catalog package: $CATALOG_PKG"
    else
        mkdir -p "$dest/.outer"
        gzip -dc "$CATALOG_PKG" | tar -xf - -C "$dest/.outer" 2>/dev/null ||
            fail "cannot extract catalog package: $CATALOG_PKG"
        [ -f "$dest/.outer/data.tar.gz" ] || fail 'catalog package has no data archive'
        gzip -dc "$dest/.outer/data.tar.gz" | tar -xf - -C "$dest" 2>/dev/null ||
            fail 'cannot extract catalog data'
        rm -rf "$dest/.outer"
    fi
}

pkg_meta() {
    path=$1
    field=$2
    if [ "$PM" = apk ]; then
        case "$field" in
            Package) key=name ;;
            Version) key=version ;;
            Architecture) key=arch ;;
            *) key=$(printf '%s' "$field" | tr 'A-Z' 'a-z') ;;
        esac
        out=$(apk adbdump "$path" 2>/dev/null) || return 1
        printf '%s\n' "$out" | awk -v k="$key" '$1 == k ":" { print $2; exit }'
    else
        d=$(mktemp -d "${TMPDIR:-/tmp}/easywrt-ctl.XXXXXX") || return 1
        if ! gzip -dc "$path" | tar -xf - -C "$d" 2>/dev/null; then
            rm -rf "$d"
            return 1
        fi
        if ! gzip -dc "$d/control.tar.gz" | tar -xf - -C "$d" 2>/dev/null; then
            rm -rf "$d"
            return 1
        fi
        ctl=$d/control
        [ -f "$ctl" ] || ctl=$d/./control
        if [ ! -f "$ctl" ]; then
            rm -rf "$d"
            return 1
        fi
        awk -v f="$field" '
            tolower(substr($0, 1, length(f) + 1)) == tolower(f) ":" {
                sub("^[^:]*: *", "")
                print
                exit
            }
        ' "$ctl"
        rc=$?
        rm -rf "$d"
        return $rc
    fi
}

pkg_depends() {
    path=$1
    if [ "$PM" = apk ]; then
        out=$(apk adbdump "$path" 2>/dev/null) || return 1
        printf '%s\n' "$out" | awk '
            /^  depends:/ { in_deps = 1; next }
            in_deps && /^    - / { sub(/^    - /, ""); print; next }
            in_deps && /^  [^ ]/ { exit }
            in_deps && /^[^ ]/ { exit }
        '
    else
        deps=$(pkg_meta "$path" Depends) || return 1
        printf '%s\n' "$deps" | tr ',' '\n' |
            sed 's/^[[:space:]]*//; s/[[:space:]]*$//' |
            while IFS= read -r dep; do
                [ -n "$dep" ] && printf '%s\n' "$dep"
            done
    fi
}

check_entry() {
    base=$1
    label=$2
    expected=$3
    case "$base" in
        @.packages.*)
            key=${base#@.packages.}
            base="@.packages['$key']" ;;
    esac
    file=$(catval "$CAT" "$base.$EXT.file") || fail "catalog missing $label artifact metadata"
    sha=$(catval "$CAT" "$base.$EXT.sha256") || fail "catalog missing $label digest"
    size=$(catval "$CAT" "$base.$EXT.size") || fail "catalog missing $label size"
    [ -n "$file" ] && [ -n "$sha" ] && [ -n "$size" ] ||
        fail "catalog has incomplete $label metadata"
    if [ "$EXT" = apk ]; then
        want_file="$expected-$CORE_VER.apk"
    else
        want_file="${expected}_${CORE_VER}_all.ipk"
    fi
    [ "$file" = "$want_file" ] ||
        fail "catalog $label artifact filename is invalid: $file"
    path="$SRC/$file"
    [ -f "$path" ] || fail "missing artifact: $file"
    actual_sha=$(sha256sum "$path" | awk '{ print $1 }')
    actual_size=$(wc -c < "$path" | tr -d ' ')
    [ "$actual_sha" = "$sha" ] ||
        fail "checksum mismatch for $label ($file): expected $sha got $actual_sha"
    [ "$actual_size" = "$size" ] ||
        fail "size mismatch for $label ($file): expected $size got $actual_size"
    pkg_name=$(pkg_meta "$path" Package) || fail "cannot read package metadata for $file"
    [ "$pkg_name" = "$expected" ] ||
        fail "unexpected package in $file: expected $expected got $pkg_name"
    pkg_ver=$(pkg_meta "$path" Version) || fail "cannot read version for $file"
    [ "$pkg_ver" = "$CORE_VER" ] ||
        fail "$expected version $pkg_ver does not match catalog core $CORE_VER"
    if [ "$label" != recovery ]; then
        entry_pkg=$(catval "$CAT" "$base.package") || fail "catalog missing $label package name"
        [ "$entry_pkg" = "$expected" ] ||
            fail "catalog $label package is $entry_pkg, expected $expected"
        entry_ver=$(catval "$CAT" "$base.version") || fail "catalog missing $label version"
        [ "$entry_ver" = "$CORE_VER" ] ||
            fail "catalog $label version $entry_ver does not match core $CORE_VER"
    fi
    printf '%s|%s\n' "$expected" "$path" >> "$ALL_LIST"
}

verify_ownership() {
    : > "$WORK/owners"
    while IFS='|' read -r name path; do
        d="$WORK/own-$name"
        rm -rf "$d"
        mkdir -p "$d/files"
        if [ "$PM" = apk ]; then
            dump=$(apk adbdump "$path" 2>/dev/null) ||
                fail "cannot inspect ownership for $name"
            if printf '%s\n' "$dump" | grep -E 'xattrs:| (user|group): ' |
                grep -v ': root$' >/dev/null; then
                fail "unsafe package ownership in $name"
            fi
            apk --allow-untrusted extract --destination "$d/files" "$path" \
                >/dev/null 2>&1 || fail "cannot inspect files for $name"
        else
            mkdir -p "$d/outer"
            gzip -dc "$path" | tar -xf - -C "$d/outer" 2>/dev/null ||
                fail "cannot inspect package files for $name"
            [ -f "$d/outer/data.tar.gz" ] ||
                fail "package $name has no data archive"
            if ! gzip -dc "$d/outer/data.tar.gz" | tar -tf - > "$d/raw" 2>/dev/null; then
                fail "cannot list package files for $name"
            fi
            if grep -Eq '(^/|(^|/)\.\.(/|$))' "$d/raw"; then
                fail "unsafe path in package $name"
            fi
            gzip -dc "$d/outer/data.tar.gz" | tar -xf - -C "$d/files" 2>/dev/null ||
                fail "cannot extract package files for $name"
        fi
        (cd "$d/files" && find . \( -type f -o -type l \) -print) |
            sed 's#^\./##' | sort > "$d.list" ||
            fail "cannot list package files for $name"
        while IFS= read -r rel; do
            [ -n "$rel" ] || continue
            printf '%s|%s\n' "$rel" "$name" >> "$WORK/owners"
        done < "$d.list"
    done < "$ALL_LIST"
    dups=$(cut -d'|' -f1 "$WORK/owners" | sort | uniq -d)
    [ -z "$dups" ] ||
        fail "multiple packages own: $(printf '%s' "$dups" | tr '\n' ' ')"
}

check_space() {
    storage="$ROOT/overlay"
    if [ ! -d "$storage" ]; then
        if [ -n "$ROOT" ]; then storage="$ROOT"; else storage=/; fi
    fi
    tmpdir="$ROOT/tmp"
    if [ ! -d "$tmpdir" ]; then
        if [ -n "$ROOT" ]; then tmpdir="$ROOT"; else tmpdir=/tmp; fi
    fi
    total=0
    while IFS='|' read -r name path; do
        size=$(wc -c < "$path" | tr -d ' ') || fail "cannot measure $name"
        total=$((total + size))
    done < "$INSTALL_LIST"
    need=$(((total + 1023) / 1024))
    [ "$need" -gt 0 ] || need=1
    check_space_at() {
        label=$1
        dir=$2
        avail=$(df -Pk "$dir" 2>/dev/null | awk 'NR == 2 { print $4 }')
        case "$avail" in
            ''|*[!0-9]*) fail "free space on $label could not be determined" ;;
        esac
        [ "$avail" -ge "$need" ] ||
            fail "not enough free space on $label: need ${need} KiB, have ${avail} KiB"
    }
    check_space_at /overlay "$storage"
    check_space_at /tmp "$tmpdir"
}

check_dependencies() {
    staged_names='luci-theme-easywrt easywrt-wifi easywrt-multiap easywrt-addon-speedtest easywrt-addon-adguard easywrt-addon-usteer easywrt-pilot-catalog easywrt-addon-traffic easywrt-addon-latency easywrt-addon-clientid easywrt-addon-chanai easywrt-addon-dns-activity easywrt-addon-history easywrt-addon-analytics easywrt-addon-cloud easywrt-addon-storage easywrt-addon-sqm easywrt-addon-parental'
    while IFS='|' read -r name path; do
        pkg_depends "$path" > "$WORK/deps" || fail "cannot read dependencies for $name"
        while IFS= read -r dep; do
            [ -n "$dep" ] || continue
            dep=${dep%%[<>=~ ]*}
            case " $staged_names " in
                *" $dep "*) continue ;;
            esac
            if ! installed "$dep"; then
                fail "missing dependency $dep for $name"
            fi
        done < "$WORK/deps"
    done < "$ALL_LIST"
}

verify_all() {
    mode=$1
    case "$mode" in core|full) ;; *) fail "unsupported mode: $mode" ;; esac
    pub="$CATDIR/etc/easywrt/addons.pub"
    CAT="$CATDIR/etc/easywrt/addons-catalog.json"
    sig="$CATDIR/etc/easywrt/addons-catalog.json.sig"
    [ -s "$pub" ] || fail 'missing catalog key'
    [ -s "$CAT" ] || fail 'missing catalog'
    [ -s "$sig" ] || fail 'missing catalog signature'
    command -v usign >/dev/null 2>&1 || fail 'usign is required to verify the catalog'
    usign -V -p "$pub" -m "$CAT" -x "$sig" >/dev/null 2>&1 ||
        fail 'catalog signature invalid'
    schema=$(catval "$CAT" '@.schema') || fail 'catalog schema missing'
    [ "$schema" = 1 ] || fail "unsupported catalog schema: $schema"
    CORE_VER=$(catval "$CAT" '@.core') || fail 'catalog core version missing'
    [ -n "$CORE_VER" ] || fail 'catalog core version missing'
    recovery_pkg=$(catval "$CAT" '@.recovery.package') || fail 'catalog recovery package missing'
    [ "$recovery_pkg" = luci-theme-easywrt ] ||
        fail "catalog recovery package is $recovery_pkg, expected luci-theme-easywrt"
    : > "$ALL_LIST"
    check_entry '@.recovery' recovery luci-theme-easywrt
    for key in speedtest adguard usteer wifi multiap traffic latency clientid \
        chanai dns-activity history analytics cloud storage sqm parental; do
        check_entry "@.packages.$key" "$key" "$(key_package "$key")"
    done
    set_catalog_pkg "$SRC"
    pkg_name=$(pkg_meta "$CATALOG_PKG" Package) || fail 'cannot read catalog package metadata'
    [ "$pkg_name" = easywrt-pilot-catalog ] ||
        fail "unexpected catalog package: $pkg_name"
    pkg_ver=$(pkg_meta "$CATALOG_PKG" Version) || fail 'cannot read catalog package version'
    [ "$pkg_ver" = "$CORE_VER" ] ||
        fail "catalog package version $pkg_ver does not match catalog core $CORE_VER"
    printf '%s|%s\n' easywrt-pilot-catalog "$CATALOG_PKG" >> "$ALL_LIST"
    check_dependencies
    verify_ownership
    : > "$INSTALL_LIST"
    core_path=$(awk -F'|' '$1 == "luci-theme-easywrt" { print $2; exit }' "$ALL_LIST")
    [ -n "$core_path" ] || fail 'core artifact missing from staged set'
    printf 'luci-theme-easywrt|%s\n' "$core_path" >> "$INSTALL_LIST"
    if [ "$mode" = full ]; then
        for name in easywrt-wifi easywrt-multiap easywrt-addon-speedtest \
            easywrt-addon-adguard easywrt-addon-usteer easywrt-addon-traffic \
            easywrt-addon-latency easywrt-addon-clientid easywrt-addon-chanai \
            easywrt-addon-dns-activity easywrt-addon-history easywrt-addon-analytics \
            easywrt-addon-storage easywrt-addon-cloud easywrt-addon-sqm easywrt-addon-parental \
            easywrt-pilot-catalog; do
            path=$(awk -F'|' -v n="$name" '$1 == n { print $2; exit }' "$ALL_LIST")
            [ -n "$path" ] || fail "missing staged package $name"
            printf '%s|%s\n' "$name" "$path" >> "$INSTALL_LIST"
        done
    else
        while IFS='|' read -r name path; do
            [ "$name" = luci-theme-easywrt ] && continue
            if installed "$name" && ! installed_at "$name" "$CORE_VER"; then
                fail "core-only set $CORE_VER would leave split module $name at a different version; use --mode full"
            fi
        done < "$ALL_LIST"
    fi
}

all_installed() {
    while IFS='|' read -r name path; do
        installed_at "$name" "$CORE_VER" || return 1
    done < "$INSTALL_LIST"
    return 0
}

managed_config_list() {
    printf '%s\n' etc/config/easywrt etc/config/cortex-speedtest \
        etc/config/cortex-latency etc/config/cortex-chanai
}

managed_state_list() {
    managed_config_list
    printf '%s\n' etc/easywrt-cloud/config.json etc/easywrt-aps/trust-test \
        etc/easywrt-aps/poll-disabled etc/easywrt-analytics/events.enabled \
        etc/easywrt-analytics/regions.enabled etc/easywrt-analytics/usb.enabled
}

snapshot_preserve() {
    : > "$WORK/preserve.sha"
    for _rel in $(managed_state_list); do
        _path="$ROOT/$_rel"
        if [ -f "$_path" ]; then
            sha256sum "$_path" >> "$WORK/preserve.sha"
        fi
    done
}

verify_preserve() {
    if [ -s "$WORK/preserve.sha" ]; then
        sha256sum -c "$WORK/preserve.sha" >/dev/null 2>&1 ||
            fail 'existing config or trust state changed during apply'
    fi
}

service_enabled() {
    for _rc in "$ROOT"/etc/rc.d/S*"$1"; do
        [ -e "$_rc" ] || [ -L "$_rc" ] || continue
        return 0
    done
    return 1
}

service_pattern() {
    case "$1" in
        easywrt-aps) echo 'easywrt-ap-poll' ;;
        cortex-speedtest) echo 'cortex-speedtest' ;;
        easywrt-cloud) echo 'easywrt-cloud' ;;
        easywrt-activity) echo 'easywrt-activity|easywrt-adguard\.uc' ;;
        easywrt-nlbwmon-watchdog) echo 'easywrt-nlbwmon-watchdog|nlbwmon-watchdog' ;;
        cortex-clientid) echo 'cortex-clientid' ;;
        cortex-latency) echo 'cortex-latency' ;;
        cortex-chanai) echo 'cortex-chanai' ;;
        cortex-live) echo 'cortex-live' ;;
        easywrt-update) echo 'easywrt-update' ;;
        easywrt-analytics) echo 'easywrt-analytics' ;;
        *) echo '' ;;
    esac
}

managed_services() {
    printf '%s\n' easywrt-aps cortex-speedtest easywrt-cloud easywrt-activity \
        easywrt-nlbwmon-watchdog cortex-clientid cortex-latency cortex-chanai \
        cortex-live easywrt-update easywrt-analytics
}

service_running() {
    _svc=$1
    if command -v ubus >/dev/null 2>&1; then
        if _ubus=$(ubus call service list "{\"name\":\"$_svc\"}" 2>/dev/null); then
            printf '%s\n' "$_ubus" | grep -Eq '"running"[[:space:]]*:[[:space:]]*true'
            return $?
        fi
    fi
    _pat=$(service_pattern "$_svc")
    [ -n "$_pat" ] || return 1
    ps w 2>/dev/null | grep -E "$_pat" | grep -v grep >/dev/null 2>&1
}

merge_baseline_services() {
    _current=$1
    _baseline=$2
    [ -f "$_baseline" ] || return 0
    while read -r _svc _init _en _run; do
        [ "$_init" = 1 ] || continue
        if awk -v s="$_svc" '$1 == s && $2 == 0 { found = 1 } END { exit !found }' "$_current"; then
            awk -v s="$_svc" -v line="$_svc $_init $_en $_run" '
                $1 == s { print line; next }
                { print }
            ' "$_current" > "$_current.tmp" || return 1
            mv "$_current.tmp" "$_current" || return 1
        fi
    done < "$_baseline"
    return 0
}

snapshot_services() {
    for _svc in $(managed_services); do
        _init=0
        [ -x "$ROOT/etc/init.d/$_svc" ] && _init=1
        _en=0
        service_enabled "$_svc" && _en=1
        _run=0
        service_running "$_svc" && _run=1
        if [ "$_svc" = easywrt-update ] && command -v uci >/dev/null 2>&1; then
            _auto=$(uci -q get easywrt.update.auto 2>/dev/null || :)
            [ "$_auto" = 0 ] && _run=0
        fi
        printf '%s %s %s %s\n' "$_svc" "$_init" "$_en" "$_run"
    done
}

restore_services() {
    _list=$1
    [ -f "$_list" ] || return 0
    while read -r _svc _init _en _run; do
        [ -n "$_svc" ] || continue
        [ "$_init" = 1 ] || continue
        _init_file="$ROOT/etc/init.d/$_svc"
        if [ ! -x "$_init_file" ]; then
            if [ "$_en" = 1 ] || [ "$_run" = 1 ]; then
                say "note: $_svc is no longer installed; its service state cannot be carried across this package change"
            fi
            continue
        fi
        # Bundled r19 polled even with no APs. Split polling requires enrollment.
        if [ "$_svc" = easywrt-aps ] && installed easywrt-multiap; then
            _paired=0
            for _ap in "$ROOT"/etc/easywrt-aps/????????????; do
                case ${_ap##*/} in *[!0-9a-f]*) continue ;; esac
                if [ ! -L "$_ap" ] && [ ! -L "$_ap/enabled" ] && [ -f "$_ap/enabled" ]; then
                    _paired=1
                    break
                fi
            done
            if [ "$_paired" = 0 ] || [ -e "$ROOT/etc/easywrt-aps/poll-disabled" ]; then
                _en=0
                _run=0
            fi
        fi
        _cur_en=0
        service_enabled "$_svc" && _cur_en=1
        _cur_run=0
        service_running "$_svc" && _cur_run=1
        if [ "$_run" = 0 ] && [ "$_cur_run" = 1 ]; then
            if ! EASYWRT_APS_AUTO=1 "$_init_file" stop >/dev/null 2>&1; then
                say "could not stop $_svc to restore its pre-migration state"
                return 1
            fi
            if [ "$_svc" = easywrt-aps ]; then
                _i=0
                while service_running easywrt-aps && [ "$_i" -lt 5 ]; do
                    sleep 1
                    _i=$((_i + 1))
                done
                if service_running easywrt-aps; then
                    say "easywrt-aps is still running after stop"
                    return 1
                fi
            fi
        fi
        if [ "$_en" = 0 ] && [ "$_cur_en" = 1 ]; then
            if ! EASYWRT_APS_AUTO=1 "$_init_file" disable >/dev/null 2>&1; then
                say "could not disable $_svc to restore its pre-migration state"
                return 1
            fi
            if service_enabled "$_svc"; then
                say "$_svc is still enabled after disable"
                return 1
            fi
            if [ "$_svc" = easywrt-aps ] && [ "$_run" = 0 ]; then
                # Bundled postinst may start the daemon asynchronously after enabling it.
                sleep 1
                if service_running easywrt-aps; then
                    if ! EASYWRT_APS_AUTO=1 "$_init_file" stop >/dev/null 2>&1; then
                        say "could not stop easywrt-aps after disabling it"
                        return 1
                    fi
                    _i=0
                    while service_running easywrt-aps && [ "$_i" -lt 5 ]; do
                        sleep 1
                        _i=$((_i + 1))
                    done
                    if service_running easywrt-aps; then
                        say "easywrt-aps is still running after stop"
                        return 1
                    fi
                fi
            fi
        elif [ "$_en" = 1 ] && [ "$_cur_en" = 0 ]; then
            if ! "$_init_file" enable >/dev/null 2>&1; then
                say "could not enable $_svc to restore its pre-migration state"
                return 1
            fi
            if ! service_enabled "$_svc"; then
                say "$_svc is still disabled after enable"
                return 1
            fi
        fi
        if [ "$_run" = 1 ] && [ "$_cur_run" = 0 ]; then
            if ! "$_init_file" start >/dev/null 2>&1; then
                say "could not start $_svc to restore its pre-migration state"
                return 1
            fi
            _i=0
            while ! service_running "$_svc" && [ "$_i" -lt 5 ]; do
                sleep 1
                _i=$((_i + 1))
            done
            if ! service_running "$_svc"; then
                say "$_svc did not start to restore its pre-migration state"
                return 1
            fi
        fi
    done < "$_list"
    return 0
}

restore_transaction_state() {
    _tdir=${1:-$TRANS}
    [ -d "$_tdir" ] || return 0
    if [ -f "$_tdir/existed" ]; then
        while IFS= read -r _rel; do
            [ -n "$_rel" ] || continue
            [ -f "$_tdir/backup/$_rel" ] || continue
            mkdir -p "$ROOT/$(dirname "$_rel")" 2>/dev/null || return 1
            cp -p "$_tdir/backup/$_rel" "$ROOT/$_rel" 2>/dev/null ||
                cp "$_tdir/backup/$_rel" "$ROOT/$_rel" 2>/dev/null || return 1
        done < "$_tdir/existed"
    fi
    if [ -f "$_tdir/services" ]; then
        restore_services "$_tdir/services" || return 1
    fi
    return 0
}

recover_orphan_sidecars() {
    for _rel in $(managed_config_list); do
        _orig="$ROOT/$_rel"
        _backup="$_orig-opkg.backup"
        _other=
        for _suffix in -opkg .apk-new -opkg.new; do
            if [ -e "$_orig$_suffix" ] || [ -L "$_orig$_suffix" ]; then
                _other="$_other ${_rel}${_suffix}"
            fi
        done
        if [ ! -e "$_orig" ] && [ ! -L "$_orig" ]; then
            if [ -e "$_backup" ] || [ -L "$_backup" ]; then
                if [ -n "$_other" ] || [ ! -f "$_backup" ] || [ -L "$_backup" ]; then
                    fail "ambiguous package-manager sidecars for $_rel; reconcile them explicitly before retrying"
                fi
                mkdir -p "$(dirname "$_orig")" ||
                    fail "cannot create directory for $_rel"
                cp -p "$_backup" "$_orig" 2>/dev/null || cp "$_backup" "$_orig" ||
                    fail "could not recover $_rel from its -opkg.backup sidecar"
                say "recovered $_rel from its preserved -opkg.backup sidecar"
            elif [ -n "$_other" ]; then
                fail "cannot safely recover $_rel: original is missing while package-manager sidecars remain (${_other# }); reconcile them explicitly before retrying"
            fi
        fi
    done
    return 0
}

cleanup_generated_sidecars() {
    _tdir=$1
    _status=0
    for _rel in $(managed_config_list); do
        for _suffix in -opkg -opkg.backup .apk-new -opkg.new; do
            _side="$ROOT/$_rel$_suffix"
            [ -e "$_side" ] || [ -L "$_side" ] || continue
            _side_rel="${_rel}${_suffix}"
            if [ -f "$_tdir/existed" ] &&
                grep -Fx "$_side_rel" "$_tdir/existed" >/dev/null 2>&1; then
                continue
            fi
            _orig="$ROOT/$_rel"
            case "$_suffix" in
                -opkg.backup)
                    if [ -f "$_orig" ] && [ -f "$_side" ] && cmp -s "$_side" "$_orig"; then
                        rm -f "$_side" 2>/dev/null || _status=1
                    else
                        say "conflicting package-manager backup sidecar ${_side_rel##*/} preserved; reconcile manually"
                        _status=1
                    fi ;;
                *)
                    if [ -e "$_orig" ] || [ -L "$_orig" ]; then
                        rm -f "$_side" 2>/dev/null || _status=1
                    else
                        say "package-manager sidecar ${_side_rel##*/} has no original; preserved for explicit recovery"
                        _status=1
                    fi ;;
            esac
        done
    done
    return $_status
}

recover_stage_transaction() {
    _sdir=$1
    _tdir="$_sdir/transaction"
    [ -f "$_tdir/active" ] || return 0
    say "recovering interrupted package transaction"
    restore_transaction_state "$_tdir" ||
        fail 'could not restore settings or service state after interrupted transaction'
    if ! cleanup_generated_sidecars "$_tdir"; then
        fail 'conflicting package-manager sidecars remain; reconcile them explicitly before retrying'
    fi
    rm -rf "$_tdir" || fail 'could not clear interrupted transaction journal'
}

snapshot_rel() {
    _srel=$1
    _spath="$ROOT/$_srel"
    if [ -L "$_spath" ]; then
        printf '%s\n' "$_srel" >> "$TRANS/existed"
        return 0
    fi
    [ -f "$_spath" ] || return 0
    mkdir -p "$TRANS/backup/$(dirname "$_srel")" ||
        fail 'cannot create configuration backup'
    cp -p "$_spath" "$TRANS/backup/$_srel" ||
        fail "cannot back up $_srel"
    printf '%s\n' "$_srel" >> "$TRANS/existed"
}

begin_transaction() {
    _sdir=$1
    _baseline=${2:-}
    TRANS="$_sdir/transaction"
    rm -rf "$TRANS" 2>/dev/null || :
    mkdir -p "$TRANS/backup" || fail 'cannot create transaction journal'
    chmod 700 "$TRANS" "$TRANS/backup" 2>/dev/null || :
    : > "$TRANS/existed"
    for _rel in $(managed_state_list); do
        snapshot_rel "$_rel"
    done
    for _rel in $(managed_config_list); do
        for _suffix in -opkg -opkg.backup .apk-new -opkg.new; do
            snapshot_rel "${_rel}${_suffix}"
        done
    done
    if [ -s "$TRANS/existed" ]; then
        sort -u "$TRANS/existed" > "$TRANS/existed.sorted" ||
            fail 'cannot record configuration snapshot'
        mv "$TRANS/existed.sorted" "$TRANS/existed" ||
            fail 'cannot record configuration snapshot'
    fi
    snapshot_services > "$TRANS/services" || fail 'cannot snapshot service state'
    if [ -n "$_baseline" ]; then
        merge_baseline_services "$TRANS/services" "$_baseline" ||
            fail 'cannot merge baseline service state'
    fi
    printf 'active\n' > "$TRANS/active"
    TRANS_ACTIVE=1
}

finish_transaction() {
    _tdir=$TRANS
    restore_transaction_state "$_tdir" ||
        fail 'could not restore preserved settings or service state'
    if ! cleanup_generated_sidecars "$_tdir"; then
        fail 'conflicting package-manager sidecars remain; reconcile them explicitly before retrying'
    fi
    rm -rf "$_tdir" || fail 'could not clear transaction journal'
    TRANS_ACTIVE=0
    TRANS=
}

verify_bundled_source() {
    [ -n "$BUNDLED" ] || return 0
    [ -f "$BUNDLED" ] || fail "bundled package not found: $BUNDLED"
    _bname=$(pkg_meta "$BUNDLED" Package) || fail 'cannot read bundled package metadata'
    [ "$_bname" = luci-theme-easywrt ] ||
        fail "unexpected bundled package: $_bname"
    _bver=$(pkg_meta "$BUNDLED" Version) || fail 'cannot read bundled package version'
    [ -n "$_bver" ] || fail 'bundled package version missing'
    installed_at luci-theme-easywrt "$_bver" ||
        fail "installed luci-theme-easywrt does not match bundled $_bver"
    if [ ! -f "$ROOT/etc/config/cortex-speedtest" ] ||
        [ ! -x "$ROOT/usr/libexec/easywrt-services" ]; then
        fail "bundled $_bver uses the pre-cortex 1.0.0 layout (no cortex configs/services); not a supported migration source"
    fi
    [ "$MODE" = full ] ||
        fail "migration from bundled $_bver requires --mode full; core-only would remove bundled optional files"
    BUNDLED_VER=$_bver
    BUNDLED_SHA=$(sha256sum "$BUNDLED" | awk '{ print $1 }')
}

remove_split_addons() {
    _remove=
    for _pkg in easywrt-addon-cloud easywrt-addon-sqm easywrt-addon-parental easywrt-addon-history \
        easywrt-addon-analytics easywrt-addon-dns-activity easywrt-addon-clientid \
        easywrt-addon-latency easywrt-addon-traffic easywrt-addon-chanai \
        easywrt-addon-usteer easywrt-addon-adguard easywrt-addon-speedtest \
        easywrt-multiap easywrt-addon-storage easywrt-wifi easywrt-pilot-catalog; do
        installed "$_pkg" && _remove="$_remove $_pkg"
    done
    [ -n "$_remove" ] || return 0
    if [ "$PM" = apk ]; then
        # shellcheck disable=SC2086
        if ! apk --no-network del $_remove >"$WORK/remove.log" 2>&1; then
            cat "$WORK/remove.log" >&2
            fail 'APK add-on removal failed'
        fi
    else
        # shellcheck disable=SC2086
        if ! opkg remove $_remove >"$WORK/remove.log" 2>&1; then
            cat "$WORK/remove.log" >&2
            fail 'OPKG add-on removal failed'
        fi
    fi
    for _pkg in $_remove; do
        if installed "$_pkg"; then
            fail "$_pkg still installed after add-on removal"
        fi
    done
}

apply_packages() {
    set --
    while IFS='|' read -r name path; do
        [ -f "$path" ] || fail "missing staged package $name"
        set -- "$@" "$path"
    done < "$INSTALL_LIST"
    [ "$#" -gt 0 ] || fail 'no packages to apply'
    if [ "$PM" = apk ]; then
        if ! apk --no-network add --force-non-repository --allow-untrusted "$@" \
            >"$WORK/install.log" 2>&1; then
            cat "$WORK/install.log" >&2
            fail 'package set install failed'
        fi
    elif [ "$DOWNGRADE" = 1 ]; then
        if ! opkg --force-downgrade install "$@" >"$WORK/install.log" 2>&1; then
            cat "$WORK/install.log" >&2
            fail 'package set install failed'
        fi
    else
        if ! opkg install "$@" >"$WORK/install.log" 2>&1; then
            cat "$WORK/install.log" >&2
            fail 'package set install failed'
        fi
    fi
}

preflight_cmd() {
    [ -n "$ARTIFACTS" ] || fail 'preflight requires --artifacts DIR'
    [ -d "$ARTIFACTS" ] || fail "artifact directory not found: $ARTIFACTS"
    SRC=$ARTIFACTS
    ALL_LIST="$WORK/all.list"
    INSTALL_LIST="$WORK/install.list"
    set_catalog_pkg "$SRC"
    extract_catalog "$WORK/cat"
    CATDIR="$WORK/cat"
    verify_all "$MODE"
    verify_bundled_source
    check_space
    state=$(classify_state)
    printf 'state: %s\nversion: %s\nmode: %s\n' "$state" "$CORE_VER" "$MODE"
    printf 'verified: catalog signature, artifact checksums, ownership, space, versions and dependencies\n'
}

stage_cmd() {
    [ -n "$ARTIFACTS" ] || fail 'stage requires --artifacts DIR'
    [ -n "$STAGE" ] || fail 'stage requires --stage DIR'
    case "$STAGE" in /|'') fail 'invalid staging directory' ;; esac
    preflight_cmd >/dev/null
    state=$(classify_state)
    if [ -e "$STAGE" ]; then
        if [ -f "$STAGE/complete" ]; then
            fail "staging directory already exists: $STAGE"
        fi
        fail "partial staging directory exists: $STAGE"
    fi
    mkdir -p "$(dirname "$STAGE")" || fail "cannot create staging parent for $STAGE"
    STAGE_TMP="$STAGE.tmp.$$"
    rm -rf "$STAGE_TMP"
    mkdir -p "$STAGE_TMP/packages" "$STAGE_TMP/catalog/etc/easywrt" ||
        fail 'cannot create staging directory'
    while IFS='|' read -r name path; do
        cp -p "$path" "$STAGE_TMP/packages/$(basename "$path")" ||
            fail "cannot stage $name"
    done < "$ALL_LIST"
    for file in addons.pub addons-catalog.json addons-catalog.json.sig; do
        cp -p "$CATDIR/etc/easywrt/$file" "$STAGE_TMP/catalog/etc/easywrt/$file" ||
            fail "cannot stage catalog $file"
    done
    if [ -n "$BUNDLED" ]; then
        mkdir -p "$STAGE_TMP/bundled" || fail 'cannot create bundled rollback directory'
        cp -p "$BUNDLED" "$STAGE_TMP/bundled/$(basename "$BUNDLED")" ||
            fail 'cannot stage bundled rollback package'
        snapshot_services > "$STAGE_TMP/baseline-services" ||
            fail 'cannot record baseline service state'
    fi
    {
        printf 'state=%s\nmode=%s\npm=%s\nversion=%s\n' \
            "$state" "$MODE" "$PM" "$CORE_VER"
        if [ -n "$BUNDLED" ]; then
            printf 'bundled_file=%s\nbundled_version=%s\nbundled_sha256=%s\n' \
                "$(basename "$BUNDLED")" "$BUNDLED_VER" "$BUNDLED_SHA"
        fi
    } > "$STAGE_TMP/state"
    : > "$STAGE_TMP/complete"
    mv "$STAGE_TMP" "$STAGE" || fail "cannot finish staging at $STAGE"
    STAGE_TMP=
    printf 'staged %s set %s (%s) at %s\n' "$MODE" "$CORE_VER" "$state" "$STAGE"
}

apply_cmd() {
    [ "$CONFIRM" = 1 ] || fail 'refusing to apply without --confirm'
    [ -n "$STAGE" ] || fail 'apply requires --stage DIR'
    [ -d "$STAGE" ] || fail "staging directory not found: $STAGE"
    [ -f "$STAGE/complete" ] || fail "incomplete or partial staging refused: $STAGE"
    [ -f "$STAGE/state" ] || fail "staging metadata missing: $STAGE"
    staged_state=$(sed -n 's/^state=//p' "$STAGE/state")
    staged_mode=$(sed -n 's/^mode=//p' "$STAGE/state")
    staged_pm=$(sed -n 's/^pm=//p' "$STAGE/state")
    staged_version=$(sed -n 's/^version=//p' "$STAGE/state")
    staged_bundled_file=$(sed -n 's/^bundled_file=//p' "$STAGE/state")
    staged_bundled_version=$(sed -n 's/^bundled_version=//p' "$STAGE/state")
    staged_bundled_sha=$(sed -n 's/^bundled_sha256=//p' "$STAGE/state")
    case "$staged_state" in fresh|upgrade|restored) ;; *) fail 'invalid staged state' ;; esac
    case "$staged_mode" in core|full) ;; *) fail 'invalid staged mode' ;; esac
    [ -n "$staged_version" ] || fail 'staged version missing'
    [ "$staged_pm" = "$PM" ] || fail "staged for package manager $staged_pm, not $PM"
    SRC="$STAGE/packages"
    CATDIR="$STAGE/catalog"
    ALL_LIST="$WORK/all.list"
    INSTALL_LIST="$WORK/install.list"
    verify_all "$staged_mode"
    [ "$CORE_VER" = "$staged_version" ] ||
        fail "staged version $staged_version does not match catalog $CORE_VER"
    if [ -n "$staged_bundled_file" ]; then
        bundled_path="$STAGE/bundled/$staged_bundled_file"
        [ -f "$bundled_path" ] || fail 'staged bundled rollback package missing'
        [ -n "$staged_bundled_version" ] && [ -n "$staged_bundled_sha" ] ||
            fail 'staged bundled rollback metadata missing'
        [ "$(sha256sum "$bundled_path" | awk '{ print $1 }')" = "$staged_bundled_sha" ] ||
            fail 'staged bundled rollback package checksum mismatch'
        [ "$(pkg_meta "$bundled_path" Package)" = luci-theme-easywrt ] ||
            fail 'staged bundled rollback package is not luci-theme-easywrt'
        [ "$(pkg_meta "$bundled_path" Version)" = "$staged_bundled_version" ] ||
            fail 'staged bundled rollback package version mismatch'
    fi
    recover_stage_transaction "$STAGE"
    if all_installed; then
        echo "already installed: $CORE_VER ($staged_mode)"
        return 0
    fi
    if [ -n "$staged_bundled_file" ]; then
        if installed_at luci-theme-easywrt "$staged_bundled_version"; then
            if [ ! -f "$ROOT/etc/config/cortex-speedtest" ] ||
                [ ! -x "$ROOT/usr/libexec/easywrt-services" ]; then
                fail "bundled $staged_bundled_version uses the pre-cortex 1.0.0 layout (no cortex configs/services); not a supported migration source"
            fi
        elif installed_at luci-theme-easywrt "$CORE_VER"; then
            while IFS='|' read -r _pkg _path; do
                [ "$_pkg" = luci-theme-easywrt ] && continue
                installed "$_pkg" || continue
                if ! installed_at "$_pkg" "$CORE_VER" &&
                    ! installed_at "$_pkg" "$staged_bundled_version"; then
                    fail "staged migration found $_pkg at an unexpected version; cannot resume partial target installation"
                fi
            done < "$ALL_LIST"
            if [ ! -f "$ROOT/etc/config/cortex-speedtest" ] ||
                [ ! -x "$ROOT/usr/libexec/easywrt-services" ]; then
                fail "target $CORE_VER layout missing; cannot continue migration"
            fi
        else
            fail "staged migration expects bundled $staged_bundled_version or partial target $CORE_VER installed"
        fi
    fi
    current=$(classify_state)
    [ "$current" = "$staged_state" ] ||
        fail "staged plan is stale: expected state $staged_state, found $current"
    check_space
    recover_orphan_sidecars
    snapshot_preserve
    begin_transaction "$STAGE"
    apply_packages
    all_installed || fail "postcondition failed: packages are not installed at $CORE_VER"
    finish_transaction
    verify_preserve
    if [ -n "$staged_bundled_file" ]; then
        echo "migrated bundled $staged_bundled_version to $staged_mode set $CORE_VER"
    else
        echo "applied $staged_mode set $CORE_VER"
    fi
}

rollback_bundled_cmd() {
    [ "$CONFIRM" = 1 ] || fail 'refusing to roll back without --confirm'
    [ -n "$STAGE" ] || fail 'rollback-bundled requires --stage DIR'
    [ -d "$STAGE" ] || fail "staging directory not found: $STAGE"
    [ -f "$STAGE/complete" ] || fail "incomplete or partial staging refused: $STAGE"
    [ -f "$STAGE/state" ] || fail "staging metadata missing: $STAGE"
    staged_pm=$(sed -n 's/^pm=//p' "$STAGE/state")
    bundled_file=$(sed -n 's/^bundled_file=//p' "$STAGE/state")
    bundled_ver=$(sed -n 's/^bundled_version=//p' "$STAGE/state")
    bundled_sha=$(sed -n 's/^bundled_sha256=//p' "$STAGE/state")
    [ "$staged_pm" = "$PM" ] || fail "staged for package manager $staged_pm, not $PM"
    [ -n "$bundled_file" ] && [ -n "$bundled_ver" ] && [ -n "$bundled_sha" ] ||
        fail 'staging metadata has no bundled rollback package'
    bundled_path="$STAGE/bundled/$bundled_file"
    [ -f "$bundled_path" ] || fail 'staged bundled rollback package missing'
    [ "$(sha256sum "$bundled_path" | awk '{ print $1 }')" = "$bundled_sha" ] ||
        fail 'staged bundled rollback package checksum mismatch'
    [ "$(pkg_meta "$bundled_path" Package)" = luci-theme-easywrt ] ||
        fail 'staged bundled rollback package is not luci-theme-easywrt'
    [ "$(pkg_meta "$bundled_path" Version)" = "$bundled_ver" ] ||
        fail 'staged bundled rollback package version mismatch'
    recover_stage_transaction "$STAGE"
    if installed_at luci-theme-easywrt "$bundled_ver"; then
        _left=
        for _pkg in easywrt-wifi easywrt-multiap easywrt-addon-speedtest \
            easywrt-addon-adguard easywrt-addon-usteer easywrt-pilot-catalog \
            easywrt-addon-traffic easywrt-addon-latency easywrt-addon-clientid \
            easywrt-addon-chanai easywrt-addon-dns-activity easywrt-addon-history \
            easywrt-addon-analytics easywrt-addon-cloud easywrt-addon-storage easywrt-addon-sqm easywrt-addon-parental; do
            installed "$_pkg" && _left=1
        done
        if [ -z "$_left" ]; then
            echo "already at bundled $bundled_ver"
            return 0
        fi
    fi
    installed luci-theme-easywrt || fail 'no EasyWRT core installation to roll back'
    recover_orphan_sidecars
    snapshot_preserve
    begin_transaction "$STAGE" "$STAGE/baseline-services"
    remove_split_addons
    if [ "$PM" = apk ]; then
        if ! apk --no-network add --force-non-repository --allow-untrusted \
            "$bundled_path" >"$WORK/rollback.log" 2>&1; then
            cat "$WORK/rollback.log" >&2
            fail "APK rollback to bundled $bundled_ver failed"
        fi
    else
        if ! opkg --force-downgrade install "$bundled_path" >"$WORK/rollback.log" 2>&1; then
            cat "$WORK/rollback.log" >&2
            fail "OPKG rollback to bundled $bundled_ver failed"
        fi
    fi
    installed_at luci-theme-easywrt "$bundled_ver" ||
        fail "bundled $bundled_ver not installed after rollback"
    finish_transaction
    verify_preserve
    echo "rolled back to bundled $bundled_ver"
}

[ "$#" -ge 1 ] || usage
ACTION=$1
shift
while [ "$#" -gt 0 ]; do
    case "$1" in
        --artifacts) [ "$#" -ge 2 ] || usage; ARTIFACTS=$2; shift 2 ;;
        --stage) [ "$#" -ge 2 ] || usage; STAGE=$2; shift 2 ;;
        --mode) [ "$#" -ge 2 ] || usage; MODE=$2; shift 2 ;;
        --pm) [ "$#" -ge 2 ] || usage; PM=$2; shift 2 ;;
        --bundled) [ "$#" -ge 2 ] || usage; BUNDLED=$2; shift 2 ;;
        --confirm) CONFIRM=1; shift ;;
        --downgrade) DOWNGRADE=1; shift ;;
        -h|--help) usage ;;
        *) fail "unknown argument: $1" ;;
    esac
done
resolve_pm
WORK=$(mktemp -d "${TMPDIR:-/tmp}/easywrt-stage.XXXXXX") ||
    fail 'cannot create temporary directory'
case "$ACTION" in
    preflight) preflight_cmd ;;
    stage) stage_cmd ;;
    apply) apply_cmd ;;
    rollback)
        DOWNGRADE=1
        apply_cmd
        ;;
    rollback-bundled) rollback_bundled_cmd ;;
    *) usage ;;
esac
