(
set -eu
umask 077
keys=/etc/dropbear/authorized_keys
[ -r /etc/openwrt_release ] && [ -d /etc/dropbear ] && [ ! -L "$keys" ] && command -v ubus >/dev/null || { echo 'Requires stock OpenWrt with Dropbear and ubus.' >&2; exit 1; }
awk -F: '$1 == "root" && length($2) > 0 { ok=1 } END { exit !ok }' /etc/shadow || { echo 'Set or lock the root password before adopting this AP.' >&2; exit 1; }
proof='@PROOF@'
updates='@UPDATES@'
chanai='@CHANAI@'
# Dropbear runs a fixed command. Never evaluate SSH_ORIGINAL_COMMAND.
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
if [ -r /etc/openwrt_release ]; then . /etc/openwrt_release;
 [ x$DISTRIB_ID != xOpenWrt ] || echo V $DISTRIB_RELEASE $mode $DISTRIB_TARGET $(cat /tmp/sysinfo/board_name); fi;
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
emit_upgrade() {
tr '\n' ' ' <<'UPGRADE'
set -ef; lock=/tmp/easywrt-owut; mode=ready;
[ ! -d $lock.failed ] || mode=failed; [ ! -d $lock ] || mode=running;
[ -x /usr/bin/owut ] && [ ! -e /usr/libexec/easywrt-ap-poll ] || mode=readonly;
case ${SSH_ORIGINAL_COMMAND-} in easywrt-upgrade:*)
 . /etc/openwrt_release; v=${SSH_ORIGINAL_COMMAND#easywrt-upgrade:};
 case $v in *[!0-9.:]*) exit 1;; esac;
 [ x$DISTRIB_ID = xOpenWrt ] && [ x${v%:*} = x$DISTRIB_RELEASE ] && [ $mode != readonly ] || exit 1;
 v=${v#*:}; echo $v | grep -Eq '^[0-9]{2}[.][0-9]{2}[.][0-9]{1,3}$' || exit 1;
 [ x${v%.*} = x${DISTRIB_RELEASE%.*} ] && [ ${v##*.} -gt ${DISTRIB_RELEASE##*.} ] || exit 1;
 umask 077; mkdir $lock; rmdir $lock.failed 2>/dev/null || :;
 (trap '' HUP; /usr/bin/owut upgrade --version-to $v && sleep 120; mkdir -p $lock.failed; rmdir $lock) </dev/null >/dev/null 2>&1 &
 echo STARTED; exit 0;; esac;
UPGRADE
}
if [ "$updates" = 1 ]; then
    [ -x /usr/bin/owut ] && [ ! -e /usr/libexec/easywrt-ap-poll ] || { echo 'Requires owut on an AP without EasyWRT.' >&2; exit 1; }
    report="$(emit_upgrade)$(emit_report)"
else
    report="mode=readonly; $(emit_report)"
fi
# Keep the extra commands out of Dropbear's length-limited key line.
helper=/etc/dropbear/easywrt-ai-@ID@-$updates
if [ "$chanai" = 1 ]; then
    /bin/ubus -S call cortex.chanai status >/dev/null || { echo 'Install Channel AI on this AP first.' >&2; exit 1; }
    tmp=$(mktemp /etc/dropbear/.easywrt.XXXXXX)
    trap 'rm -f "$tmp"' EXIT
    cat > "$tmp" <<'AI'
set -ef
case ${SSH_ORIGINAL_COMMAND-} in
    easywrt-ai:status) exec /bin/ubus -S call cortex.chanai status;;
    easywrt-ai:24h|easywrt-ai:7d)
        exec /bin/ubus -S call cortex.chanai history "{\"range\":\"${SSH_ORIGINAL_COMMAND#*:}\",\"limit\":50}";;
    easywrt-ai:*)
        cmd=${SSH_ORIGINAL_COMMAND#*:}
        case $cmd in *[!a-z0-9:-]*) exit 1;; esac
        method=${cmd%%:*}; args=${cmd#*:}; radio=${args%%:*}
        printf '%s\n' "$radio" | grep -Eq '^radio[0-9]{1,3}$' || exit 1
        case $method in
            optimize) [ "$args" = "$radio" ] || exit 1
                exec /bin/ubus -S call cortex.chanai optimize "{\"radio\":\"$radio\"}";;
            apply|dismiss) plan=${args#*:}
                printf '%s\n' "$plan" | grep -Eq "^$radio-[0-9]{1,12}$" || exit 1
                exec /bin/ubus -S call cortex.chanai "$method" "{\"radio\":\"$radio\",\"plan_id\":\"$plan\"}";;
            *) exit 1;;
        esac;;
esac
AI
    printf '%s\n' "$report" | sed 's/echo NET;/echo NET; echo AI;/' >> "$tmp"
    mv "$tmp" "$helper"
    report="exec /bin/sh $helper"
fi
if [ -n "$proof" ]; then
    report='case ${SSH_ORIGINAL_COMMAND-} in easywrt-pair) echo '"$proof"'; exit 0;; esac; '"$report"
fi
entry='command="'"$report"'",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding'"$suffix"
# Dropbear ignores authorized_keys lines over 3000 bytes.
[ "${#entry}" -lt 3000 ] || { echo 'Reporting command too long.' >&2; exit 1; }
[ ! -e "$keys" ] || [ -f "$keys" ] || exit 1
tmp=$(mktemp /etc/dropbear/.easywrt.XXXXXX)
trap 'rm -f "$tmp"' EXIT
if [ -f "$keys" ]; then
    awk -v suffix="$suffix" '$0 !~ /^command="[^"]*",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding / || length($0) < length(suffix) || substr($0,length($0)-length(suffix)+1) != suffix' "$keys" > "$tmp"
fi
printf '%s\n' "$entry" >> "$tmp"
cmp -s "$tmp" "$keys" 2>/dev/null || mv "$tmp" "$keys"
if [ "$chanai" = 1 ]; then echo 'Channel AI access enabled'; else rm -f /etc/dropbear/easywrt-ai-@ID@-0 /etc/dropbear/easywrt-ai-@ID@-1; fi
if [ -n "$proof" ]; then echo 'Ready to pair'; elif [ "$updates" = 1 ]; then echo 'OpenWrt updates enabled'; else echo 'Reporting only'; fi
)
