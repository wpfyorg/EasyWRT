(
set -eu
umask 077
keys=/etc/dropbear/authorized_keys
[ -r /etc/openwrt_release ] && [ -d /etc/dropbear ] && [ ! -L "$keys" ] && command -v dropbearkey >/dev/null && command -v ubus >/dev/null || { echo 'Requires stock OpenWrt with Dropbear and ubus.' >&2; exit 1; }
awk -F: '$1 == "root" && length($2) > 0 { ok=1 } END { exit !ok }' /etc/shadow || { echo 'Set or lock the root password before adopting this AP.' >&2; exit 1; }
host=''
for key in /etc/dropbear/dropbear_ed25519_host_key /etc/dropbear/dropbear_ecdsa_host_key /etc/dropbear/dropbear_rsa_host_key; do
    [ -s "$key" ] || continue
    host=$(dropbearkey -y -f "$key" 2>/dev/null | awk '/^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) AAAA/ { print $1, $2; exit }')
    [ -z "$host" ] || break
done
[ -n "$host" ] || { echo 'No supported public SSH host key found.' >&2; exit 1; }
# Dropbear runs this fixed command instead of anything requested by the controller.
# Do not interpolate the submitted name, address, or SSH_ORIGINAL_COMMAND.
# One physical authorized_keys line. Keep shell quoting inside the command
# single-quoted; never evaluate the contents of a device or route field.
suffix=' @PUBLIC@ easywrt-ap-@ID@'
emit_report() {
tr '\n' ' ' <<'REPORT'
set -ef; seen=; radios=$(/bin/ubus list);
for ap in $radios; do case $ap in hostapd.*) ;; *) continue;; esac;
 /bin/ubus -S call $ap get_status; /bin/ubus -S call $ap get_clients; seen=y;
done; [ x$seen = xy ] || echo EMPTY;
set +e; exec 2>/dev/null; echo NET;
set +f; set -- /sys/class/net/*; set -f;
for d do n=${d##*/}; case $n in *[!a-zA-Z0-9_.-]*) continue;; esac;
 if [ -d $d/phy80211 ]; then
  iw dev $n link | awk -v t=W -v n=$n '/^Connected to /{print t,n,$3}';
  iw dev $n station dump | awk -v t=M -v n=$n '/^Station /{p=$2} /mesh plink:.*ESTAB/{print t,n,p}';
 elif [ -d $d/device ] && [ ! -d $d/dsa ] && [ x$(cat $d/type) = x1 ]; then
  printf 'P %s' $n; for f in carrier speed duplex statistics/rx_bytes statistics/tx_bytes address; do
   printf ' %s' $(cat $d/$f || echo -); done; echo;
 fi;
done;
set -- $(ip -4 route show default | awk '/^default /{c++; if($2~/^via$/ && $4~/^dev$/ && !/nexthop/){g=$3;d=$5}} END{if(c==1)print g,d}');
[ $# = 2 ] || exit 0;
b=$2; set -- $(awk -v g=$1 -v b=$2 '$1==g && $3~/^0x2$/ && $6==b{print $4}' /proc/net/arp);
[ $# = 1 ] || exit 0; echo G $b $1;
v=; if [ -f /proc/net/vlan/$b ]; then
 v=$(awk '/VID:/{for(i=1;i<NF;i++) if($i~/^VID:$/)print $(i+1)}' /proc/net/vlan/$b);
 b=$(awk '/^Device:/{print $2}' /proc/net/vlan/$b); [ x$b != x ] && [ x$v != x ] || exit 0;
fi;
bridge fdb show | awk -v m=$1 -v b=$b -v v=$v -v t=F '$1==m && $2~/^dev$/ && !/permanent|self|static/ {master=0; vlan=0; for(i=4;i<NF;i++){if($i~/^master$/ && $(i+1)==b) master=1; if($i~/^vlan$/) vlan=$(i+1)} if(master && (!v || vlan==v)) print t,$3}';
exit 0
REPORT
}
report=$(emit_report)
entry='command="'"$report"'",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding'"$suffix"
[ ! -e "$keys" ] || [ -f "$keys" ] || exit 1
tmp=$(mktemp /etc/dropbear/.easywrt.XXXXXX)
trap 'rm -f "$tmp"' EXIT
if [ -f "$keys" ]; then
    awk -v suffix="$suffix" '$0 !~ /^command="[^"]*",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding / || length($0) < length(suffix) || substr($0,length($0)-length(suffix)+1) != suffix' "$keys" > "$tmp"
fi
printf '%s\n' "$entry" >> "$tmp"
cmp -s "$tmp" "$keys" 2>/dev/null || mv "$tmp" "$keys"
printf 'Paste this public host key into EasyWRT:\n%s\n' "$host"
)
