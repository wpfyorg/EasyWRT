#!/bin/bash
# Isolated OpenWrt VM for the updater: r18 -> r19 package upgrade and local
# signed r19 -> r20 -> rollback fixtures. Never run on a real router.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
mode=${1:-apk}
split=0
case "$mode" in
    apk|opkg) pm=$mode ;;
    split-apk) pm=apk; split=1 ;;
    split-opkg) pm=opkg; split=1 ;;
    *) echo "usage: $0 apk|opkg|split-apk|split-opkg" >&2; exit 2 ;;
esac
if [ "$pm" = apk ] && [ -z "${APK:-}" ]; then
    if [ -x /tmp/easywrt-d-apk/build/src/apk ]; then
        export APK=/tmp/easywrt-d-apk/build/src/apk
    elif command -v apk >/dev/null 2>&1; then
        export APK=$(command -v apk)
    fi
fi
if [ "$split" = 1 ] && [ "$pm" = apk ] && { [ -z "${APK:-}" ] || [ ! -x "$APK" ]; }; then
    echo "missing local apk tool; set APK=/path/to/apk-tools-3" >&2
    exit 1
fi
if [ "$split" = 1 ]; then
    "$root/runtime/update-fixtures.sh" split
else
    "$root/runtime/update-fixtures.sh"
fi
mkdir -p .work/runtime
cd .work/runtime
case "$pm" in
    apk) release=25.12.6 ;;
    opkg) release=24.10.5 ;;
esac
base=openwrt-$release-armsr-armv8
fetch() {
    local file=$base-$1
    if [ ! -f "$file" ]; then
        curl -fSL "https://downloads.openwrt.org/releases/$release/targets/armsr/armv8/$file" -o "$file.part"
        mv "$file.part" "$file"
    fi
    echo "$2  $file" | shasum -a 256 -c -
}
if [ "$release" = 24.10.5 ]; then
    fetch generic-kernel.bin c3c7276e8cf3108168323523cc58a0c9656e72f59e0014f440be0ab739efc90b
    fetch rootfs.cpio.gz ca7f273ba6109351bc02dabdc19fafd0d30f701517226c92c667b964c17f7034
else
    fetch generic-kernel.bin 2b9ce48df5536e993ee691339057828488e4a31be9c2bb5d3f6120f1135fcbb0
    fetch rootfs.cpio.gz 3b2650b0ec84980258a28e45c869d7915d7dc33c2b66d850a01f2b1edc761379
fi
bash ../../runtime/build-boot.sh
stage=$(mktemp -d "$PWD/upd-stage.XXXXXX")
guest="$root/verification/update-guest.sh"
if [ "$split" = 1 ]; then
    guest=$(mktemp "$PWD/update-split-guest.XXXXXX.sh")
    cat > "$guest" <<'GUEST_EOF'
#!/bin/sh
# Isolated split-pilot updater rehearsal. Never run on a real router.
exec >/dev/console 2>&1
trap 'echo EASYWRT_UPDATE_FAIL EASYWRT_FAIL' EXIT
set -eu
echo EASYWRT_UPDATE_SPLIT_START
if [ -f /r19-core.apk ]; then pm=apk; ext=apk; else pm=opkg; ext=ipk; fi
echo "package manager: $pm"

install_one() {
    if [ "$pm" = apk ]; then
        apk --no-network add --force-non-repository --allow-untrusted "$1"
    else
        opkg install "$1"
    fi
}
install_set() {
    v=$1
    install_one "/r$v-core.$ext"
    set --
    for short in wifi multiap speedtest adguard usteer traffic latency \
        clientid chanai dns-activity history analytics storage cloud sqm parental catalog; do
        set -- "$@" "/r$v-$short.$ext"
    done
    if [ "$pm" = apk ]; then
        apk --no-network add --force-non-repository --allow-untrusted "$@"
    else
        opkg install "$@"
    fi
}
installed() {
    pkg=$1; ver=$2
    if [ "$pm" = apk ]; then
        apk info -e "$pkg=$ver" >/dev/null 2>&1
    else
        opkg status "$pkg" 2>/dev/null | grep -Fx "Version: $ver" >/dev/null
    fi
}
verify_set() {
    v=$1
    for pkg in luci-theme-easywrt easywrt-wifi easywrt-multiap \
        easywrt-addon-speedtest easywrt-addon-adguard easywrt-addon-usteer \
        easywrt-addon-traffic easywrt-addon-latency easywrt-addon-clientid \
        easywrt-addon-chanai easywrt-addon-dns-activity easywrt-addon-history \
        easywrt-addon-analytics easywrt-addon-cloud easywrt-addon-storage easywrt-addon-sqm easywrt-addon-parental \
        easywrt-pilot-catalog; do
        installed "$pkg" "1.1.0-r$v" || { echo "not installed: $pkg r$v"; exit 1; }
    done
}
poll_job() {
    i=0
    while [ $i -lt 120 ]; do
        status=$(ubus call easywrt.update status 2>/dev/null || true)
        done=$(echo "$status" | jsonfilter -e '@.job.done' 2>/dev/null || true)
        if [ "$done" = "true" ]; then echo "$status"; return 0; fi
        sleep 1
        i=$((i + 1))
    done
    echo "$status"
    return 1
}

install_set 19
verify_set 19
[ ! -e /etc/easywrt-analytics/events.enabled ]
[ ! -e /etc/easywrt-analytics/regions.enabled ]
if ls /etc/rc.d/S*easywrt-analytics >/dev/null 2>&1; then echo "unexpected analytics startup link"; exit 1; fi
[ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ]
uci set easywrt.onboarding.state='complete'
uci set easywrt.update.auto='0'
uci commit easywrt
echo 'split r19 set installed'

mkdir -p /etc/easywrt /fixture/packages
chmod 700 /etc/easywrt
usign -G -p /tmp/test.pub -s /tmp/test.key
for v in 19 20 21; do
    d="/fixture/v1.1.0-r$v/packages"
    mkdir -p "$d"
    if [ "$pm" = apk ]; then
        cp "/r$v-core.apk" "$d/luci-theme-easywrt-1.1.0-r$v.apk"
        for pair in wifi:easywrt-wifi multiap:easywrt-multiap \
            speedtest:easywrt-addon-speedtest adguard:easywrt-addon-adguard \
            usteer:easywrt-addon-usteer traffic:easywrt-addon-traffic \
            latency:easywrt-addon-latency clientid:easywrt-addon-clientid \
            chanai:easywrt-addon-chanai dns-activity:easywrt-addon-dns-activity \
            history:easywrt-addon-history analytics:easywrt-addon-analytics \
            cloud:easywrt-addon-cloud storage:easywrt-addon-storage sqm:easywrt-addon-sqm parental:easywrt-addon-parental \
            catalog:easywrt-pilot-catalog; do
            id=${pair%%:*}; pkg=${pair#*:}
            cp "/r$v-$id.apk" "$d/$pkg-1.1.0-r$v.apk"
        done
    else
        cp "/r$v-core.ipk" "$d/luci-theme-easywrt_1.1.0-r${v}_all.ipk"
        for pair in wifi:easywrt-wifi multiap:easywrt-multiap \
            speedtest:easywrt-addon-speedtest adguard:easywrt-addon-adguard \
            usteer:easywrt-addon-usteer traffic:easywrt-addon-traffic \
            latency:easywrt-addon-latency clientid:easywrt-addon-clientid \
            chanai:easywrt-addon-chanai dns-activity:easywrt-addon-dns-activity \
            history:easywrt-addon-history analytics:easywrt-addon-analytics \
            cloud:easywrt-addon-cloud storage:easywrt-addon-storage sqm:easywrt-addon-sqm parental:easywrt-addon-parental \
            catalog:easywrt-pilot-catalog; do
            id=${pair%%:*}; pkg=${pair#*:}
            cp "/r$v-$id.ipk" "$d/${pkg}_1.1.0-r${v}_all.ipk"
        done
    fi
done

core_entry() {
    v=$1
    if [ "$pm" = apk ]; then
        file="/fixture/v1.1.0-r$v/packages/luci-theme-easywrt-1.1.0-r$v.apk"
    else
        file="/fixture/v1.1.0-r$v/packages/luci-theme-easywrt_1.1.0-r${v}_all.ipk"
    fi
    sha=$(sha256sum "$file" | cut -d' ' -f1)
    size=$(wc -c < "$file" | tr -d ' ')
    printf '"apk":{"file":"luci-theme-easywrt-1.1.0-r%s.apk","sha256":"%s","size":%s},"ipk":{"file":"luci-theme-easywrt_1.1.0-r%s_all.ipk","sha256":"%s","size":%s}' \
        "$v" "$sha" "$size" "$v" "$sha" "$size"
}
module_entry() {
    id=$1; pkg=$2; deps=$3; v=$4
    if [ "$pm" = apk ]; then
        file="/fixture/v1.1.0-r$v/packages/$pkg-1.1.0-r$v.apk"
        fmt=apk; name="$pkg-1.1.0-r$v.apk"
    else
        file="/fixture/v1.1.0-r$v/packages/${pkg}_1.1.0-r${v}_all.ipk"
        fmt=ipk; name="${pkg}_1.1.0-r${v}_all.ipk"
    fi
    sha=$(sha256sum "$file" | cut -d' ' -f1)
    size=$(wc -c < "$file" | tr -d ' ')
    printf '"%s":{"package":"%s","version":"1.1.0-r%s","depends":%s,"%s":{"file":"%s","sha256":"%s","size":%s,"arch":"all"}}' \
        "$id" "$pkg" "$v" "$deps" "$fmt" "$name" "$sha" "$size"
}
set_json() {
    v=$1
    printf '{%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s}' \
        "$(module_entry wifi easywrt-wifi '["luci-theme-easywrt"]' "$v")" \
        "$(module_entry multiap easywrt-multiap '["luci-theme-easywrt","easywrt-wifi"]' "$v")" \
        "$(module_entry speedtest easywrt-addon-speedtest '["luci-theme-easywrt"]' "$v")" \
        "$(module_entry adguard easywrt-addon-adguard '["luci-theme-easywrt"]' "$v")" \
        "$(module_entry usteer easywrt-addon-usteer '["luci-theme-easywrt","easywrt-wifi"]' "$v")" \
        "$(module_entry catalog easywrt-pilot-catalog '["luci-theme-easywrt"]' "$v")" \
        "$(module_entry traffic easywrt-addon-traffic '["luci-theme-easywrt"]' "$v")" \
        "$(module_entry latency easywrt-addon-latency '["luci-theme-easywrt"]' "$v")" \
        "$(module_entry clientid easywrt-addon-clientid '["luci-theme-easywrt"]' "$v")" \
        "$(module_entry chanai easywrt-addon-chanai '["luci-theme-easywrt","easywrt-wifi"]' "$v")" \
        "$(module_entry dns-activity easywrt-addon-dns-activity '["luci-theme-easywrt"]' "$v")" \
        "$(module_entry history easywrt-addon-history '["luci-theme-easywrt"]' "$v")" \
        "$(module_entry analytics easywrt-addon-analytics '["luci-theme-easywrt"]' "$v")" \
        "$(module_entry cloud easywrt-addon-cloud '["luci-theme-easywrt","easywrt-addon-storage"]' "$v")" \
        "$(module_entry storage easywrt-addon-storage '["luci-theme-easywrt"]' "$v")" \
        "$(module_entry sqm easywrt-addon-sqm '["luci-theme-easywrt"]' "$v")" \
        "$(module_entry parental easywrt-addon-parental '["luci-theme-easywrt"]' "$v")"
}
write_meta() {
    latest=$1; with_sets=$2; shift 2
    releases=; sets=
    for v in "$@"; do
        [ -z "$releases" ] || releases="$releases,"
        releases="$releases\"1.1.0-r$v\":{$(core_entry "$v")}"
        if [ "$with_sets" = 1 ]; then
            [ -z "$sets" ] || sets="$sets,"
            sets="$sets\"1.1.0-r$v\":$(set_json "$v")"
        fi
    done
    [ -z "$sets" ] || sets=",\"sets\":{$sets}"
    printf '{"schema":1,"latest":"1.1.0-r%s","releases":{%s}%s,"changelog":"## [1.1.0-r%s](https://example.test) — 2026-12-22\\n\\n- Split fixture.\\n"}\n' \
        "$latest" "$releases" "$sets" "$latest" > /fixture/packages/update.json
    usign -S -m /fixture/packages/update.json -s /tmp/test.key -x /fixture/packages/update.json.sig
}

/usr/sbin/uhttpd -f -p 127.0.0.1:8081 -h /fixture >/tmp/uhttpd.log 2>&1 &
sleep 1
uci set easywrt.update.base='http://127.0.0.1:8081/packages/'
uci set easywrt.update.pkg_base='http://127.0.0.1:8081/'
uci set easywrt.update.pubkey='/tmp/test.pub'
uci set easywrt.update.health_s='4'
uci commit easywrt
/etc/init.d/rpcd reload
ubus -t 10 wait_for easywrt.update

# Core-only metadata must block the split update without changing packages.
write_meta 20 0 19 20
# wait_for may see the previous rpcd just before it exits on reload.
if ! checked=$(ubus call easywrt.update check 2>/dev/null); then
    ubus -t 10 wait_for easywrt.update
    checked=$(ubus call easywrt.update check)
fi
[ "$(echo "$checked" | jsonfilter -e '@.can_install')" = "false" ]
[ "$(echo "$checked" | jsonfilter -e '@.why')" = "split_update" ]
blocked=$(ubus call easywrt.update install)
[ "$(echo "$blocked" | jsonfilter -e '@.ok')" = "false" ]
[ "$(echo "$blocked" | jsonfilter -e '@.error')" = "split_update" ]
verify_set 19
echo 'core-only metadata blocked without mutation'

write_meta 20 1 19 20
cp /fixture/packages/update.json.sig /tmp/sig.good
printf 'bad' > /fixture/packages/update.json.sig
bad=$(ubus call easywrt.update check)
[ "$(echo "$bad" | jsonfilter -e '@.error')" = "signature" ]
cp /tmp/sig.good /fixture/packages/update.json.sig
ubus call easywrt.update check >/dev/null
echo 'tampered split metadata signature rejected'

if [ "$pm" = apk ]; then
    tamper="/fixture/v1.1.0-r20/packages/easywrt-wifi-1.1.0-r20.apk"
else
    tamper="/fixture/v1.1.0-r20/packages/easywrt-wifi_1.1.0-r20_all.ipk"
fi
cp "$tamper" /tmp/wifi.good
printf 'Z' | dd of="$tamper" bs=1 count=1 conv=notrunc 2>/dev/null
installed=$(ubus call easywrt.update install)
[ "$(echo "$installed" | jsonfilter -e '@.ok')" = "true" ]
status=$(poll_job)
[ "$(echo "$status" | jsonfilter -e '@.job.done')" = "true" ]
[ "$(echo "$status" | jsonfilter -e '@.job.ok')" = "false" ]
[ "$(echo "$status" | jsonfilter -e '@.job.error')" = "stage" ]
verify_set 19
cp /tmp/wifi.good "$tamper"
echo 'tampered module artifact blocked before mutation'

if [ "$pm" = opkg ]; then
    opkg install /r20-wifi.ipk
    installed easywrt-wifi 1.1.0-r20
    mismatch=$(ubus call easywrt.update check)
    [ "$(echo "$mismatch" | jsonfilter -e '@.can_install')" = "false" ]
    [ "$(echo "$mismatch" | jsonfilter -e '@.why')" = "split_mismatch" ]
    blocked=$(ubus call easywrt.update install)
    [ "$(echo "$blocked" | jsonfilter -e '@.error')" = "split_mismatch" ]
    opkg --force-downgrade install /r19-wifi.ipk
    verify_set 19
    echo 'mismatched core and module versions blocked'
fi

write_meta 20 1 19 20
ubus call easywrt.update check >/dev/null
started=$(ubus call easywrt.update install)
[ "$(echo "$started" | jsonfilter -e '@.ok')" = "true" ]
status=$(poll_job)
[ "$(echo "$status" | jsonfilter -e '@.job.ok')" = "true" ]
[ "$(echo "$status" | jsonfilter -e '@.current')" = "1.1.0-r20" ]
verify_set 20
if ls /etc/rc.d/S*easywrt-analytics >/dev/null 2>&1; then echo "unexpected analytics startup link"; exit 1; fi
[ "$(uci -q get easywrt.onboarding.state)" = complete ]
echo 'matching split set upgraded r19 to r20'

write_meta 21 1 20 21
ubus call easywrt.update check >/dev/null
started=$(ubus call easywrt.update install)
[ "$(echo "$started" | jsonfilter -e '@.ok')" = "true" ]
status=$(poll_job)
[ "$(echo "$status" | jsonfilter -e '@.job.done')" = "true" ]
[ "$(echo "$status" | jsonfilter -e '@.job.ok')" = "false" ]
[ "$(echo "$status" | jsonfilter -e '@.job.rolled_back')" = "true" ]
[ "$(echo "$status" | jsonfilter -e '@.current')" = "1.1.0-r20" ]
verify_set 20
echo 'failed r21 health check rolled back whole split set to r20'
trap - EXIT
echo EASYWRT_UPDATE_SPLIT_PASS EASYWRT_UPDATE_PASS EASYWRT_PASS
GUEST_EOF
    chmod 755 "$guest"
fi
trap 'rm -rf "$stage"; [ "$split" = 1 ] && rm -f "$guest"' EXIT
gzip -dc "$base-rootfs.cpio.gz" > upd-ram
(
    cd "$stage"
    mkdir -p etc fixture
    cp "$root/packages/update.json" "$root/packages/update.json.sig" fixture/
    cp "$guest" etc/rc.local
    chmod 755 etc/rc.local
    ext=apk; [ "$pm" = opkg ] && ext=ipk
    if [ "$split" = 1 ]; then
        for v in 19 20 21; do
            dir="$root/.work/update-fixture/split-r$v"
            for spec in core:luci-theme-easywrt wifi:easywrt-wifi multiap:easywrt-multiap \
                speedtest:easywrt-addon-speedtest adguard:easywrt-addon-adguard \
                usteer:easywrt-addon-usteer traffic:easywrt-addon-traffic \
                latency:easywrt-addon-latency clientid:easywrt-addon-clientid \
                chanai:easywrt-addon-chanai dns-activity:easywrt-addon-dns-activity \
                history:easywrt-addon-history analytics:easywrt-addon-analytics \
                cloud:easywrt-addon-cloud storage:easywrt-addon-storage sqm:easywrt-addon-sqm parental:easywrt-addon-parental \
                catalog:easywrt-pilot-catalog; do
                short=${spec%%:*}
                pkg=${spec#*:}
                if [ "$pm" = apk ]; then
                    cp "$dir/$pkg-1.1.0-r$v.apk" "r$v-$short.apk"
                else
                    cp "$dir/${pkg}_1.1.0-r${v}_all.ipk" "r$v-$short.ipk"
                fi
            done
        done
    elif [ "$pm" = apk ]; then
        # r19 is a retained historical artifact in packages/, unlike dist/
        # which tracks the current public install.sh version.
        cp "$root/packages/luci-theme-easywrt-1.1.0-r18.apk" r18.apk
        cp "$root/packages/luci-theme-easywrt-1.1.0-r19.apk" r19.apk
        cp "$root/.work/update-fixture/luci-theme-easywrt-1.1.0-r20.apk" r20.apk
        cp "$root/.work/update-fixture/luci-theme-easywrt-1.1.0-r21.apk" r21.apk
    else
        cp "$root/packages/luci-theme-easywrt_1.1.0-r18_all.ipk" r18.ipk
        cp "$root/packages/luci-theme-easywrt_1.1.0-r19_all.ipk" r19.ipk
        cp "$root/.work/update-fixture/luci-theme-easywrt_1.1.0-r20_all.ipk" r20.ipk
        cp "$root/.work/update-fixture/luci-theme-easywrt_1.1.0-r21_all.ipk" r21.ipk
    fi
    # The fixture metadata carries both package formats for every release.
    cp "$root/packages/luci-theme-easywrt-1.1.0-r19.apk" r19.apk 2>/dev/null || true
    cp "$root/packages/luci-theme-easywrt_1.1.0-r19_all.ipk" r19.ipk 2>/dev/null || true
    cp "$root/.work/update-fixture/luci-theme-easywrt-1.1.0-r20.apk" r20.apk 2>/dev/null || true
    cp "$root/.work/update-fixture/luci-theme-easywrt_1.1.0-r20_all.ipk" r20.ipk 2>/dev/null || true
    cp "$root/.work/update-fixture/luci-theme-easywrt-1.1.0-r21.apk" r21.apk 2>/dev/null || true
    cp "$root/.work/update-fixture/luci-theme-easywrt_1.1.0-r21_all.ipk" r21.ipk 2>/dev/null || true
    find . | cpio -o -H newc
) >> upd-ram
./boot "$base-generic-kernel.bin" upd-ram | tee console-update.log
