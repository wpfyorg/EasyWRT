#!/bin/sh
# Only for the throwaway, networkless OpenWrt VM created by apk-vm.sh.
exec >/dev/console 2>&1
set -e
trap 'echo EASYWRT_FAIL' EXIT
uci get luci.main.mediaurlbase | grep -Fx /luci-static/bootstrap
# Confirm the production installer refuses this volatile VM.
if sh /install.sh >/tmp/refusal 2>&1; then exit 1; fi
grep -F 'Persistent storage required' /tmp/refusal
# Simulate only the mount report, download and RAM-install exception. Use the
# actual VM's APK database, checksum, dependencies, activation and upgrade hooks.
sed -e 's|^    fs=.*|    fs=squashfs|' -e 's|/proc/mounts|/tmp/test-mounts|g' \
    -e 's|^    wget -O .*|    cp /easywrt.apk "$dir/$file"|' \
    -e 's|apk --no-network add |apk --no-network add --force-non-repository |' /install.sh >/tmp/install-test
echo '/dev/ubi0_1 /overlay ubifs rw,relatime 0 0' >/tmp/test-mounts
if [ -f /previous.apk ]; then
    apk --no-network add --force-non-repository --allow-untrusted /previous.apk
fi
sh /tmp/install-test
apk info -e 'luci-theme-easywrt=1.0.0-r2'
sh /tmp/install-test | grep -F 'No changes made.'
apk info -e luci-theme-easywrt
uci get luci.main.mediaurlbase | grep -Fx /luci-static/easywrt
/usr/libexec/package-manager-call list-installed >/tmp/installed.json
grep -q luci-theme-easywrt /tmp/installed.json
echo 'APK installed, activated and visible in Software'
printf 'EasyVM-247x\nEasyVM-247x\n' | passwd root
export SERVER_NAME=localhost SERVER_PORT=80 SERVER_PROTOCOL=HTTP/1.1 HTTP_HOST=localhost
export REMOTE_ADDR=127.0.0.1 SCRIPT_NAME=/cgi-bin/luci PATH_INFO=/admin/status/easywrt
export REQUEST_URI=$SCRIPT_NAME$PATH_INFO REQUEST_METHOD=GET
login() {
    body="luci_username=root&luci_password=$1"
    printf %s "$body" | REQUEST_METHOD=POST CONTENT_TYPE=application/x-www-form-urlencoded CONTENT_LENGTH=${#body} /www/cgi-bin/luci > /tmp/login
}
login wrong
grep -q 'Invalid username' /tmp/login
login EasyVM-247x
cookie=$(sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*\);.*/\1/p' /tmp/login | head -1)
[ -n "$cookie" ]
export HTTP_COOKIE="$cookie"
for path in / /admin/status/easywrt /admin/status/overview /admin/system/package-manager /admin/network/network /admin/network/firewall; do
    echo "Testing $path"
    PATH_INFO="$path" REQUEST_URI="$SCRIPT_NAME$path" /www/cgi-bin/luci >/tmp/view
    grep -q 'menu-easywrt' /tmp/view || { head -c 600 /tmp/view; exit 1; }
    case "$path" in
        /|/admin/status/easywrt) grep -q 'admin-status-easywrt\|"easywrt"' /tmp/view ;;
        /admin/system/package-manager) grep -q 'package-manager' /tmp/view ;;
    esac
done
if [ -f /feed/packages.adb ]; then
    # Use the release feed's signed index in this offline, RAM-only guest.
    mv /etc/apk/repositories.d /tmp/original-feeds
    echo '/feed/packages.adb' >/etc/apk/repositories
    /usr/libexec/package-manager-call update
    /usr/libexec/package-manager-call install luci-i18n-base-fr
    apk info -e luci-i18n-base-fr
    /usr/libexec/package-manager-call remove luci-i18n-base-fr
    if apk info -e luci-i18n-base-fr; then exit 1; fi
    echo 'Feed package install and removal verified'
fi
apk --no-network del luci-theme-easywrt
uci get luci.main.mediaurlbase | grep -Fx /luci-static/bootstrap
PATH_INFO=/admin/status/overview REQUEST_URI=$SCRIPT_NAME/admin/status/overview /www/cgi-bin/luci >/tmp/after
grep -q menu-bootstrap /tmp/after
echo 'Removal and fallback verified'
echo '/dev/vda2 / ext4 rw,relatime 0 0' >/tmp/test-mounts
sh /tmp/install-test
uci get luci.main.mediaurlbase | grep -Fx /luci-static/easywrt
echo 'Fresh install with simulated disk root verified'
trap - EXIT
echo EASYWRT_PASS
