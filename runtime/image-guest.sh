#!/bin/sh
# Isolated offline OpenWrt guest rehearsal for opt-in image first boot.
# Never run on a real router. Staged by runtime/image-smoke.sh as /etc/rc.local.
exec >/dev/console 2>&1
trap 'echo EASYWRT_FAIL EASYWRT_IMAGE_FAIL' EXIT
set -eu
echo EASYWRT_IMAGE_START

helper=/usr/libexec/easywrt-image-firstboot
marker=/etc/easywrt-image-factory
done_state=/etc/easywrt-image-firstboot.done
config=/etc/config/easywrt

fail() {
    echo "EASYWRT_IMAGE_ERROR: $*"
    ls -l "$marker" "$done_state" "$helper" 2>&1 || :
    cat "$config" 2>&1 || :
    exit 1
}

[ -x "$helper" ] || fail 'image first-boot helper missing'
[ "$(cat "$marker")" = easywrt-image-factory-v1 ] || fail 'factory marker invalid'
[ -f "$done_state" ] || fail 'first boot did not record reconciled state'
[ "$(cat "$done_state")" = done ] || fail 'reconciled state content changed'
[ "$(uci -q get easywrt.onboarding.state)" = pending ] || fail 'fresh factory image did not mark onboarding pending'
[ "$(uci -q get easywrt.update.auto)" = 1 ] || fail 'factory settings were not preserved'
[ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ] || fail 'EasyWRT theme not selected'
[ -s /www/luci-static/bootstrap/cascade.css ] || fail 'Bootstrap recovery theme missing'
[ -s /www/luci-static/easywrt/cascade.css ] || fail 'EasyWRT theme assets missing'
echo EASYWRT_IMAGE_PASS factory-first-boot-pending

# Repeated boot/helper run must not rewrite config or duplicate onboarding.
before=$(sha256sum "$config" | awk '{print $1}')
"$helper"
[ "$(sha256sum "$config" | awk '{print $1}')" = "$before" ] || fail 'repeat run rewrote config'
[ "$(grep -c "config onboarding" "$config")" = 1 ] || fail 'repeat run duplicated onboarding'
echo EASYWRT_IMAGE_PASS repeat-boot-idempotent

# Restored image: existing complete state and user settings survive, even
# when the done marker is absent and the config sits in the writable overlay.
uci set easywrt.onboarding.state='complete'
uci set easywrt.onboarding.step='9'
uci set easywrt.update.auto='0'
uci commit easywrt
printf '\n# restored-setting\n' >> "$config"
mkdir -p /overlay/upper/etc/config
cp "$config" /overlay/upper/etc/config/easywrt
rm -f "$done_state"
before=$(sha256sum "$config" | awk '{print $1}')
"$helper"
[ "$(sha256sum "$config" | awk '{print $1}')" = "$before" ] || fail 'restored config was rewritten'
[ "$(uci -q get easywrt.onboarding.state)" = complete ] || fail 'restored onboarding state changed'
[ "$(uci -q get easywrt.update.auto)" = 0 ] || fail 'restored setting changed'
[ -f "$done_state" ] || fail 'restored image did not record reconciled state'
echo EASYWRT_IMAGE_PASS restored-image-preserved

# Upgrade/restore onto an image without the marker: no config rewrite or
# onboarding re-open even when onboarding section is absent.
cp "$config" /tmp/restored-config
uci delete easywrt.onboarding
uci commit easywrt
before=$(sha256sum "$config" | awk '{print $1}')
mv "$marker" /tmp/factory-marker
rm -f "$done_state"
"$helper"
[ "$(sha256sum "$config" | awk '{print $1}')" = "$before" ] || fail 'unmarked image rewrote config'
[ ! -e "$done_state" ] || fail 'unmarked image created state'
grep -q "option auto '0'" "$config" || fail 'unmarked image lost setting'
echo EASYWRT_IMAGE_PASS unmarked-image-noop
mv /tmp/factory-marker "$marker"

# Isolated temp roots for absent/ambiguous markers and interrupted first boot.
r=/tmp/image-root
rm -rf "$r"
mkdir -p "$r/etc/config"
EASYWRT_ROOT="$r" "$helper"
[ ! -e "$r/etc/config/easywrt" ] && [ ! -e "$r/etc/easywrt-image-firstboot.done" ] ||
    fail 'absent marker acted'
printf 'v1\n' > "$r/etc/easywrt-image-factory"
EASYWRT_ROOT="$r" "$helper"
[ ! -e "$r/etc/config/easywrt" ] && [ ! -e "$r/etc/easywrt-image-firstboot.done" ] ||
    fail 'ambiguous marker acted'
rm -f "$r/etc/easywrt-image-factory"
printf 'easywrt-image-factory-v1\n' > "$r/etc/easywrt-image-factory"
printf "config onboarding 'onboarding'\n\toption state 'pending'\n" > "$r/etc/config/easywrt"
cp "$r/etc/config/easywrt" /tmp/interrupted-config
EASYWRT_ROOT="$r" "$helper"
cmp -s "$r/etc/config/easywrt" /tmp/interrupted-config || fail 'interrupted boot rewrote config'
[ "$(grep -c "config onboarding" "$r/etc/config/easywrt")" = 1 ] || fail 'interrupted boot duplicated onboarding'
[ -f "$r/etc/easywrt-image-firstboot.done" ] || fail 'interrupted boot not reconciled'
echo EASYWRT_IMAGE_PASS interrupted-reconciled

# No secrets are stored in marker or state files.
for file in "$marker" "$r/etc/easywrt-image-firstboot.done"; do
    [ "$(wc -l < "$file")" -le 1 ] || fail "unexpected extra marker content: $file"
done
echo EASYWRT_IMAGE_PASS markers-non-secret

trap - EXIT
echo EASYWRT_PASS EASYWRT_IMAGE_PASS
