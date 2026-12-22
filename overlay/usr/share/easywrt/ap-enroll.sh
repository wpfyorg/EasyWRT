(
set -eu
umask 077
keys=/etc/dropbear/authorized_keys
[ -r /etc/openwrt_release ] && [ -d /etc/dropbear ] && [ ! -L "$keys" ] && command -v ubus >/dev/null || { echo 'Requires stock OpenWrt with Dropbear and ubus.' >&2; exit 1; }
awk -F: '$1 == "root" && length($2) > 0 { ok=1 } END { exit !ok }' /etc/shadow || { echo 'Set or lock the root password before adopting this AP.' >&2; exit 1; }
proof='@PROOF@'
updates='@UPDATES@'
chanai='@CHANAI@'
manage='@MANAGE@'
# Dropbear runs a fixed command. Never evaluate SSH_ORIGINAL_COMMAND.
# One physical authorized_keys line. Keep shell quoting inside the command
# single-quoted; never evaluate the contents of a device or route field.
suffix=' @PUBLIC@ easywrt-ap-@ID@'
emit_report() {
tr '\n' ' ' <<'REPORT'
set -ef; seen=; radios=$(/bin/ubus list);
[ "$ctl" != 1 ] || echo 'CTL 1';
if [ -r /proc/uptime ] && [ -r /proc/meminfo ]; then
 up=$(cut -d. -f1 /proc/uptime);
 mem=$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} /^MemFree:/{f=$2} END{print t+0, (a==""?f:a)+0}' /proc/meminfo);
 load=$(awk '{print $1, $2, $3}' /proc/loadavg 2>/dev/null || echo '0 0 0');
 df=$(df -k / /tmp 2>/dev/null | awk 'NR>1{n++; if(n==1){a=$3;b=$2} else if(n==2){c=$3;d=$2}} END{print a+0, b+0, c+0, d+0}');
 echo "S $up $mem $load $df";
fi;
if command -v uci >/dev/null 2>&1; then
 for r in $(uci -q show wireless 2>/dev/null | sed -n 's/^wireless\.\([a-zA-Z0-9_]*\)=wifi-device$/\1/p'); do
  band=$(uci -q get wireless.$r.band 2>/dev/null || :); case $band in 2g|5g|6g) ;; *) case $(uci -q get wireless.$r.hwmode 2>/dev/null || :) in 11a|11ac|11ax) band=5g;; 11b|11g|11ng|11n) band=2g;; *) band=-;; esac;; esac;
  ch=$(uci -q get wireless.$r.channel 2>/dev/null || :); [ -n "$ch" ] || ch=-;
  ht=$(uci -q get wireless.$r.htmode 2>/dev/null || :); [ -n "$ht" ] || ht=-;
  dis=$(uci -q get wireless.$r.disabled 2>/dev/null || :); [ "$dis" = 1 ] || dis=0;
  echo "R $r $band $ch $ht $dis";
 done;
 for i in $(uci -q show wireless 2>/dev/null | sed -n 's/^wireless\.\([a-zA-Z0-9_]*\)=wifi-iface$/\1/p'); do
  dev=$(uci -q get wireless.$i.device 2>/dev/null || :); ssid=$(uci -q get wireless.$i.ssid 2>/dev/null || :);
  dis=$(uci -q get wireless.$i.disabled 2>/dev/null || :); [ "$dis" = 1 ] && dis=1 || dis=0;
  [ -n "$dev" ] && [ -n "$ssid" ] && echo "I $dev $dis $ssid";
 done;
fi;
for ap in $radios; do case $ap in hostapd.*) ;; *) continue;; esac;
 /bin/ubus -S call $ap get_status; /bin/ubus -S call $ap get_clients; seen=y;
done; [ x$seen = xy ] || echo EMPTY;
set +e; exec 2>/dev/null; echo NET; [ "$ai" != 1 ] || echo AI;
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
fi
tmp=$(mktemp /etc/dropbear/.easywrt.XXXXXX)
trap 'rm -f "$tmp"' EXIT
{
    echo '#!/bin/sh'
    echo "ctl='$manage'"
    echo "ai='$chanai'"
    if [ "$updates" = 1 ]; then emit_upgrade; else echo 'mode=readonly'; fi
    emit_report
} > "$tmp"
mv "$tmp" /etc/dropbear/easywrt-report-@ID@
report='exec /bin/sh /etc/dropbear/easywrt-report-@ID@'
# Keep the extra commands out of Dropbear's length-limited key line.
helper=/etc/dropbear/easywrt-ai-@ID@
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
    mv "$tmp" "$helper"
fi
if [ "$manage" = 1 ]; then
    tmp=$(mktemp /etc/dropbear/.easywrt.XXXXXX)
    trap 'rm -f "$tmp"' EXIT
    cat > "$tmp" <<'CTL'
#!/bin/sh
set -ef
umask 077
wifi=/etc/config/wireless
allow=/etc/dropbear/easywrt-ctl-@ID@.backups
owned=/etc/dropbear/easywrt-ctl-@ID@.owned
drop=${owned%/*}
valid_ssid() {
    [ -n "$1" ] && [ "$(printf '%s' "$1" | wc -c)" -le 32 ] &&
    ! printf '%s' "$1" | LC_ALL=C grep -q '[[:cntrl:]]'
}
valid_key() {
    case $1 in
        '') [ "$2" = none ] || [ "$2" = owe ];;
        *) [ "$2" != none ] && [ "$2" != owe ] || return 1
           if [ "$(printf '%s' "$1" | wc -c)" -eq 64 ] && printf '%s' "$1" | LC_ALL=C grep -Eq '^[0-9a-fA-F]{64}$'; then return 0; fi
           printf '%s' "$1" | LC_ALL=C grep -Eq '^[ -~]{8,63}$';;
    esac
}
u() { uci -q -c "$work" -t "$work/.uci" "$@"; }
radio_for_band() {
    for r in $(u show wireless 2>/dev/null | sed -n 's/^wireless\.\([a-zA-Z0-9_]*\)=wifi-device$/\1/p'); do
        b=$(u get wireless.$r.band 2>/dev/null || :);
        case $b in 2g|5g|6g) ;; *) case $(u get wireless.$r.hwmode 2>/dev/null || :) in 11a|11ac|11ax) b=5g;; 11b|11g|11ng|11n) b=2g;; *) b=;; esac;; esac;
        [ "$b" = "$1" ] && { echo "$r"; return 0; }
    done
    return 1
}
set_owned() {
    src=$1
    if [ ! -s "$src" ]; then rm -f "$owned"; return 0; fi
    t=$(mktemp "$drop/.owned.XXXXXX") || return 1
    if ! cp "$src" "$t" || ! chmod 600 "$t" || ! mv "$t" "$owned"; then rm -f "$t"; return 1; fi
    return 0
}
install_config() {
    src=$1
    new=$(mktemp /etc/config/.wireless.XXXXXX) || return 1
    if ! cp "$src" "$new" || ! chmod 600 "$new" || ! mv "$new" "$wifi"; then
        rm -f "$new"
        return 1
    fi
    if ! wifi reload >/dev/null 2>&1; then
        return 1
    fi
    return 0
}
backup_wifi() {
    [ -f "$wifi" ] && [ ! -L "$wifi" ] || exit 1
    h=$(sha256sum "$wifi" | awk '{print $1}')
    case $h in ''|*[!0-9a-f]*) exit 1;; esac
    [ "$(printf '%s' "$h" | wc -c)" -eq 64 ] || exit 1
    t=$(mktemp "$drop/.backups.XXXXXX") || exit 1
    if [ -f "$allow" ] && [ ! -L "$allow" ]; then
        { printf '%s\n' "$h"; cat "$allow"; } | awk '!seen[$0]++' | head -n 16 > "$t"
    else
        printf '%s\n' "$h" > "$t"
    fi
    if ! chmod 600 "$t" || ! mv "$t" "$allow"; then rm -f "$t"; exit 1; fi
    cat "$wifi"
}
apply_wifi() {
    [ -f "$wifi" ] && [ ! -L "$wifi" ] || exit 1
    work=$(mktemp -d /tmp/easywrt-ctl.XXXXXX) || exit 1
    trap 'rm -rf "$work"' EXIT
    mkdir -p "$work/.uci"
    cp "$wifi" "$work/wireless" || exit 1
    if [ -f /etc/config/network ] && [ ! -L /etc/config/network ]; then cp /etc/config/network "$work/network" || exit 1; fi
    tmp="$work/payload"
    dd of="$tmp" bs=1 count=8193 2>/dev/null || :
    size=$(wc -c < "$tmp")
    [ "$size" -gt 0 ] && [ "$size" -le 8192 ] || exit 1
    if [ -f "$owned" ] && [ ! -L "$owned" ]; then cp "$owned" "$work/owned" || exit 1; else : > "$work/owned"; fi
    {
        IFS= read -r header || exit 1
        [ "$header" = 'EASYWRT-WIFI 1' ] || exit 1
        count=0; seen=' '
        while IFS='	' read -r tag def band net enc ssid key extra; do
            [ "$tag" = 'D' ] && [ -z "${extra-}" ] || exit 1
            printf '%s' "$def" | LC_ALL=C grep -Eq '^[a-z0-9_]{1,16}$' || exit 1
            case $band in 2g|5g|6g) ;; *) exit 1;; esac
            printf '%s' "$net" | LC_ALL=C grep -Eq '^[a-zA-Z0-9_]{1,15}$' || exit 1
            case $enc in none|owe|psk2|sae|sae-mixed|psk-mixed) ;; *) exit 1;; esac
            valid_ssid "$ssid" || exit 1
            valid_key "$key" "$enc" || exit 1
            u show network 2>/dev/null | grep -q "^network\.$net=interface$" || exit 1
            sec="ew_${def}_${band}"
            case $seen in *" $sec "*) exit 1;; esac
            seen="$seen$sec "
            if u show wireless 2>/dev/null | grep -q "^wireless\.$sec="; then
                grep -Fxq "$sec" "$work/owned" || exit 1
            fi
            grep -Fxq "$sec" "$work/owned" || printf '%s\n' "$sec" >> "$work/owned"
            count=$((count+1))
        done
    } < "$tmp"
    [ "$count" -gt 0 ] || exit 1
    applied=0; skipped=0
    {
        IFS= read -r header || exit 1
        while IFS='	' read -r tag def band net enc ssid key extra; do
            sec="ew_${def}_${band}"
            r=$(radio_for_band "$band" || : )
            if [ -z "$r" ]; then skipped=$((skipped+1)); continue; fi
            u set wireless.$sec=wifi-iface
            u set wireless.$sec.device="$r"
            u set wireless.$sec.mode=ap
            u set wireless.$sec.ssid="$ssid"
            u set wireless.$sec.network="$net"
            u set wireless.$sec.disabled=0
            case $enc in
                none|owe) u set wireless.$sec.encryption="$enc"; u delete wireless.$sec.key 2>/dev/null || :;;
                *) u set wireless.$sec.encryption="$enc"; u set wireless.$sec.key="$key";;
            esac
            applied=$((applied+1))
        done
    } < "$tmp"
    [ "$applied" -gt 0 ] || exit 1
    u commit wireless
    [ -s "$work/wireless" ] || exit 1
    cp "$wifi" "$work/prev" || exit 1
    if [ -f "$owned" ] && [ ! -L "$owned" ]; then cp "$owned" "$work/prev-owned" || exit 1; else : > "$work/prev-owned"; fi
    set_owned "$work/owned" || exit 1
    if ! install_config "$work/wireless"; then
        set_owned "$work/prev-owned" || :
        install_config "$work/prev" || :
        exit 1
    fi
    echo "OK $applied $skipped"
}
rollback_wifi() {
    [ -f "$wifi" ] && [ ! -L "$wifi" ] || exit 1
    work=$(mktemp -d /tmp/easywrt-ctl.XXXXXX) || exit 1
    trap 'rm -rf "$work"' EXIT
    tmp="$work/payload"
    dd of="$tmp" bs=1 count=65537 2>/dev/null || :
    size=$(wc -c < "$tmp")
    [ "$size" -gt 0 ] && [ "$size" -le 65536 ] || exit 1
    [ "$(LC_ALL=C tr -d '\000' < "$tmp" | wc -c)" -eq "$size" ] || exit 1
    grep -Eq '^[[:space:]]*config[[:space:]]+wifi-device([[:space:]]|$)' "$tmp" || exit 1
    if LC_ALL=C grep -Ev '^[[:space:]]*(#|$|config |option |list )' "$tmp" >/dev/null; then exit 1; fi
    h=$(sha256sum "$tmp" | awk '{print $1}')
    case $h in ''|*[!0-9a-f]*) exit 1;; esac
    if [ ! -f "$allow" ] || [ -L "$allow" ] || ! grep -Fxq "$h" "$allow"; then exit 1; fi
    cp "$wifi" "$work/prev" || exit 1
    if ! install_config "$tmp"; then
        install_config "$work/prev" || :
        exit 1
    fi
    echo OK
}
case ${SSH_ORIGINAL_COMMAND-} in
    easywrt-ctl:log)
        /sbin/logread 2>/dev/null | tail -n 200
        exit 0;;
    easywrt-ctl:reboot)
        echo STARTED
        (sleep 1; /sbin/reboot) </dev/null >/dev/null 2>&1 &
        exit 0;;
    easywrt-ctl:backup) backup_wifi; exit 0;;
    easywrt-ctl:apply) apply_wifi; exit 0;;
    easywrt-ctl:rollback) rollback_wifi; exit 0;;
    *) exit 1;;
esac
CTL
    mv "$tmp" /etc/dropbear/easywrt-ctl-@ID@
else
    rm -f /etc/dropbear/easywrt-ctl-@ID@ /etc/dropbear/easywrt-ctl-@ID@.backups /etc/dropbear/easywrt-ctl-@ID@.owned
fi
if [ "$chanai" = 1 ]; then
    report='case ${SSH_ORIGINAL_COMMAND-} in easywrt-ai:*) exec /bin/sh /etc/dropbear/easywrt-ai-@ID@;; esac; '"$report"
fi
if [ "$manage" = 1 ]; then
    report='case ${SSH_ORIGINAL_COMMAND-} in easywrt-ctl:*) exec /bin/sh /etc/dropbear/easywrt-ctl-@ID@;; esac; '"$report"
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
if [ "$chanai" = 1 ]; then echo 'Channel AI access enabled'; else rm -f /etc/dropbear/easywrt-ai-@ID@ /etc/dropbear/easywrt-ai-@ID@-0 /etc/dropbear/easywrt-ai-@ID@-1; fi
if [ "$manage" = 1 ]; then echo 'Device management enabled'; fi
if [ "$updates" = 1 ]; then echo 'OpenWrt updates enabled'; fi
if [ -n "$proof" ]; then echo 'Ready to pair'; elif [ "$manage$chanai$updates" = 000 ]; then echo 'Reporting only'; fi
)
