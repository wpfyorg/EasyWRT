(
set -eu
umask 077
keys=/etc/dropbear/authorized_keys
[ -f "$keys" ] && [ ! -L "$keys" ] || exit 1
tmp=$(mktemp /etc/dropbear/.easywrt.XXXXXX)
trap 'rm -f "$tmp"' EXIT
awk -v suffix=' @PUBLIC@ easywrt-ap-@ID@' '$0 !~ /^command="[^"]*",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding / || length($0) < length(suffix) || substr($0,length($0)-length(suffix)+1) != suffix' "$keys" > "$tmp"
mv "$tmp" "$keys"
rm -f /etc/dropbear/easywrt-ai-@ID@ /etc/dropbear/easywrt-ai-@ID@-0 /etc/dropbear/easywrt-ai-@ID@-1 /etc/dropbear/easywrt-ctl-@ID@ /etc/dropbear/easywrt-ctl-@ID@.backups /etc/dropbear/easywrt-ctl-@ID@.owned /etc/dropbear/easywrt-report-@ID@
echo 'EasyWRT reporting key removed.'
)
