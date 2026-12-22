#!/bin/sh
# Isolated OpenWrt VM: install r18, upgrade to r19 with the package manager,
# then exercise the r19 updater with local signed fixtures.
exec >/dev/console 2>&1
trap 'echo EASYWRT_UPDATE_FAIL EASYWRT_FAIL' EXIT
set -eu
echo EASYWRT_UPDATE_START

if [ -f /r18.apk ]; then pm=apk; else pm=opkg; fi
if [ "$pm" = apk ]; then
    apk --no-network add --force-non-repository --allow-untrusted /r18.apk
    apk info -e luci-theme-easywrt=1.1.0-r18
    apk --no-network add --force-non-repository --allow-untrusted /r19.apk
    apk info -e luci-theme-easywrt=1.1.0-r19
else
    opkg install /r18.ipk
    opkg status luci-theme-easywrt | grep -Fx 'Version: 1.1.0-r18'
    opkg install /r19.ipk
    opkg status luci-theme-easywrt | grep -Fx 'Version: 1.1.0-r19'
fi
uci get luci.main.mediaurlbase | grep -Fx /luci-static/easywrt
/etc/init.d/rpcd reload
ubus -t 10 wait_for easywrt.update
ubus call easywrt.update status | jsonfilter -e '@.current' | grep -Fx 1.1.0-r19
echo 'r18 package upgraded to r19 and updater RPC registered'

mkdir -p /etc/easywrt /fixture/packages
chmod 700 /etc/easywrt
usign -G -p /tmp/test.pub -s /tmp/test.key
usign -V -p /etc/easywrt/update.pub -m /fixture/update.json -x /fixture/update.json.sig

for v in 19 20 21; do
    mkdir -p "/fixture/v1.1.0-r$v/packages"
    cp "/r$v.apk" "/fixture/v1.1.0-r$v/packages/luci-theme-easywrt-1.1.0-r$v.apk"
    cp "/r$v.ipk" "/fixture/v1.1.0-r$v/packages/luci-theme-easywrt_1.1.0-r${v}_all.ipk"
done

json_entry() {
    version=$1
    apk_file="luci-theme-easywrt-1.1.0-r$version.apk"
    ipk_file="luci-theme-easywrt_1.1.0-r${version}_all.ipk"
    apk_dir="/fixture/v1.1.0-r$version/packages"
    apk_sha=$(sha256sum "$apk_dir/$apk_file" | cut -d' ' -f1)
    ipk_sha=$(sha256sum "$apk_dir/$ipk_file" | cut -d' ' -f1)
    apk_size=$(wc -c < "$apk_dir/$apk_file" | tr -d ' ')
    ipk_size=$(wc -c < "$apk_dir/$ipk_file" | tr -d ' ')
    printf '"1.1.0-r%s":{"apk":{"file":"%s","sha256":"%s","size":%s},"ipk":{"file":"%s","sha256":"%s","size":%s}}' \
        "$version" "$apk_file" "$apk_sha" "$apk_size" "$ipk_file" "$ipk_sha" "$ipk_size"
}

write_meta() {
    latest=$1
    shift
    releases=
    for v in "$@"; do
        [ -z "$releases" ] || releases="$releases,"
        releases="$releases$(json_entry "$v")"
    done
    printf '{"schema":1,"latest":"1.1.0-r%s","releases":{%s},"changelog":"## [1.1.0-r%s](https://example.test) — 2026-12-22\\n\\n- Fixture update.\\n"}\n' \
        "$latest" "$releases" "$latest" > /fixture/packages/update.json
    usign -S -m /fixture/packages/update.json -s /tmp/test.key -x /fixture/packages/update.json.sig
}

write_meta 20 19 20
/usr/sbin/uhttpd -f -p 127.0.0.1:8081 -h /fixture >/tmp/uhttpd.log 2>&1 &
sleep 1
uci set easywrt.update.base='http://127.0.0.1:8081/packages/'
uci set easywrt.update.pkg_base='http://127.0.0.1:8081/'
uci set easywrt.update.pubkey='/tmp/test.pub'
uci set easywrt.update.health_s='4'
uci commit easywrt
/etc/init.d/rpcd reload
ubus -t 10 wait_for easywrt.update

checked=$(ubus call easywrt.update check)
[ "$(echo "$checked" | jsonfilter -e '@.latest')" = "1.1.0-r20" ]
[ "$(echo "$checked" | jsonfilter -e '@.newer')" = "true" ]
[ "$(echo "$checked" | jsonfilter -e '@.can_install')" = "true" ]
cp /fixture/packages/update.json.sig /tmp/sig.good
printf 'bad' > /fixture/packages/update.json.sig
bad=$(ubus call easywrt.update check)
[ "$(echo "$bad" | jsonfilter -e '@.error')" = "signature" ]
cp /tmp/sig.good /fixture/packages/update.json.sig
ubus call easywrt.update check >/dev/null
echo 'signed metadata accepted and tampered signature rejected'

installed=$(ubus call easywrt.update install)
[ "$(echo "$installed" | jsonfilter -e '@.ok')" = "true" ]
[ "$(echo "$installed" | jsonfilter -e '@.ok')" = "true" ]
/etc/init.d/rpcd reload
ubus -t 10 wait_for easywrt.update
i=0
while [ $i -lt 90 ]; do
    status=$(ubus call easywrt.update status) || { sleep 1; i=$((i + 1)); continue; }
    done=$(echo "$status" | jsonfilter -e '@.job.done' 2>/dev/null || true)
    [ "$done" = "true" ] && break
    sleep 1
    i=$((i + 1))
done
echo "$status"
[ "$(echo "$status" | jsonfilter -e '@.job.done')" = "true" ]
[ "$(echo "$status" | jsonfilter -e '@.job.ok')" = "true" ]
[ "$(echo "$status" | jsonfilter -e '@.current')" = "1.1.0-r20" ]
if [ "$pm" = apk ]; then
    apk info -e luci-theme-easywrt=1.1.0-r20
else
    opkg status luci-theme-easywrt | grep -Fx 'Version: 1.1.0-r20'
fi
echo 'r19 to r20 detached update survived rpcd reload and passed health'

write_meta 21 20 21
ubus call easywrt.update check >/dev/null
ok=$(ubus call easywrt.update install | jsonfilter -e '@.ok')
[ "$ok" = true ]
i=0
while [ $i -lt 120 ]; do
    status=$(ubus call easywrt.update status)
    done=$(echo "$status" | jsonfilter -e '@.job.done' 2>/dev/null || true)
    [ "$done" = "true" ] && break
    sleep 1
    i=$((i + 1))
done
echo "$status"
[ "$(echo "$status" | jsonfilter -e '@.job.done')" = "true" ]
[ "$(echo "$status" | jsonfilter -e '@.job.ok')" = "false" ]
[ "$(echo "$status" | jsonfilter -e '@.job.rolled_back')" = "true" ]
[ "$(echo "$status" | jsonfilter -e '@.current')" = "1.1.0-r20" ]
echo 'failed r21 health check rolled back to r20'
trap - EXIT
echo EASYWRT_UPDATE_PASS EASYWRT_PASS
