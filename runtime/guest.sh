#!/bin/sh
exec >/dev/console 2>&1
trap 'echo EASYWRT_FAIL' EXIT
set -e
echo EASYWRT_START
uci get luci.main.mediaurlbase | grep -Fx /luci-static/easywrt
password='Test-VM-19x'
printf '%s\n%s\n' "$password" "$password" | passwd root
export SERVER_NAME=localhost SERVER_PORT=80 SERVER_PROTOCOL=HTTP/1.1 HTTP_HOST=localhost
export REMOTE_ADDR=127.0.0.1 SCRIPT_NAME=/cgi-bin/luci PATH_INFO=/admin/status/overview
export REQUEST_URI=$SCRIPT_NAME$PATH_INFO REQUEST_METHOD=GET
/www/cgi-bin/luci >/tmp/login
grep '^Status: 403' /tmp/login
grep -q luci_password /tmp/login
grep -q /luci-static/easywrt /tmp/login
body="luci_username=root&luci_password=$password"
printf %s "$body" | REQUEST_METHOD=POST CONTENT_TYPE=application/x-www-form-urlencoded CONTENT_LENGTH=${#body} /www/cgi-bin/luci >/tmp/post
grep '^Status: 302' /tmp/post
cookie=$(sed -n 's/^set-cookie: \([^;]*\);.*/\1/p' /tmp/post | head -1)
[ -n "$cookie" ]
ubus call session get "{\"ubus_rpc_session\":\"${cookie#*=}\"}" | grep -q '"root"'
ubus call system board | grep -F "$(cat /etc/expected-release)"
HTTP_COOKIE="$cookie" /www/cgi-bin/luci >/tmp/dashboard
grep '^Status: 200' /tmp/dashboard
grep -q menu-easywrt /tmp/dashboard
grep -F "instantiateView('status/index')" /tmp/dashboard
wget -q -O /tmp/menu http://127.0.0.1/luci-static/resources/menu-easywrt.js
[ -s /tmp/menu ]
wget -q -O /tmp/style http://127.0.0.1/luci-static/easywrt/cascade.css
[ -s /tmp/style ]
trap - EXIT
echo EASYWRT_PASS
