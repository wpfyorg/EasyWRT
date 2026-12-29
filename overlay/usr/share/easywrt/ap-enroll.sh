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
[ "$ctl" != 1 ] || echo 'CTL 2';
if [ -r /proc/uptime ] && [ -r /proc/meminfo ]; then
 up=$(cut -d. -f1 /proc/uptime);
 mem=$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} /^MemFree:/{f=$2} END{print t+0, (a==""?f:a)+0}' /proc/meminfo);
 load=$(awk '{print $1, $2, $3}' /proc/loadavg 2>/dev/null || echo '0 0 0');
 df=$(df -Pk / /tmp 2>/dev/null | awk 'NR>1{n++; if(n==1){a=$3;b=$2} else if(n==2){c=$3;d=$2}} END{print a+0, b+0, c+0, d+0}');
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
m=; [ ! -r /tmp/sysinfo/model ] || read -r m < /tmp/sysinfo/model || :; [ -z "$m" ] || echo "HM $m";
c=$(awk -F: '{k=$1; gsub(/^[ \t]+|[ \t]+$/,"",k); v=$2; gsub(/^[ \t]+|[ \t]+$/,"",v); if(v=="")next; if(k=="model name"&&!a)a=v; else if(k=="cpu model"&&!b)b=v; else if(k=="Processor"&&!c)c=v; else if(k=="system type"&&!d)d=v; else if(k=="Hardware"&&!e)e=v} END{if(a)print a; else if(b)print b; else if(c)print c; else if(d)print d; else if(e)print e}' /proc/cpuinfo 2>/dev/null); [ -z "$c" ] || echo "HC $c";
t=; set +f; for tf in /sys/class/thermal/thermal_zone*/temp /sys/class/hwmon/hwmon*/temp1_input; do [ -r "$tf" ] || continue; t=; read -r t < "$tf" || :; case $t in ''|*[!0-9-]*) t=; continue;; esac; printf '%s\n' "$t" | grep -Eq '^-?[0-9]+$' || { t=; continue; }; t=$(awk -v v="$t" 'BEGIN{if(v>200||v<-200)v/=1000; if(v>=-40&&v<=150)printf "%.1f", v}'); [ -n "$t" ] || continue; break; done; set -f; [ -z "$t" ] || echo "HT $t";
o=$(df -Pk /overlay 2>/dev/null | awk 'NR==2 && $4 ~ /^[0-9]+$/ {print $4*1024; exit}'); [ -z "$o" ] || echo "HO $o";
rel=${DISTRIB_RELEASE-}; ker=; [ ! -r /proc/sys/kernel/osrelease ] || read -r ker < /proc/sys/kernel/osrelease || :; [ -n "$rel" ] || rel=-; [ -n "$ker" ] || ker=-; { [ "$rel" = - ] && [ "$ker" = - ]; } || echo "HK $rel $ker";
set +f; set -- /sys/class/net/*; set -f;
for d do n=${d##*/}; case $n in *[!a-zA-Z0-9_.-]*) continue;; esac;
 if [ -d $d/phy80211 ]; then
  { echo '@@LINK@@'; iw dev $n link 2>/dev/null; echo '@@INFO@@'; iw dev $n info 2>/dev/null; echo '@@SURVEY@@'; iw dev $n survey dump 2>/dev/null; echo '@@STATIONS@@'; rc=0; iw dev $n station dump 2>/dev/null || rc=$?; echo "@@STARC@@ $rc"; } | awk -v n=$n 'function finish_survey(   pct){ if(!s_have)return; if(s_total>0&&s_busy_have){pct=int(s_busy*100/s_total+0.5); if(pct>100)pct=100}else pct="-"; if(s_inuse&&!c_inuse){c_inuse=1;c_noise=s_noise;c_busy=pct}else if(!c_inuse&&!c_freq&&freq!=""&&s_cur==freq){c_freq=1;c_noise=s_noise;c_busy=pct} if(s_blocks==1){f_noise=s_noise;f_busy=pct} s_have=0 } function finish_sta(){ if(!st_have)return; if(st_mesh){ if(st_mac!=""){ print "M",n,st_mac; if(st_sig!="")print "HMS",n,st_mac,st_sig } } else if(iftype=="AP"){ clients++ } st_have=0; st_mesh=0; st_sig=""; st_mac="" } /^@@LINK@@$/{ section="link"; next } /^@@INFO@@$/{ section="info"; next } /^@@SURVEY@@$/{ section="survey"; next } /^@@STATIONS@@$/{ section="stations"; next } /^@@STARC@@ /{ sta_ok=($2==0); next } section=="link"&&/^Connected to /{ print "W",n,$3; next } section=="info"{ if($1=="wiphy"&&$2~/^[0-9]+$/)phy="phy" $2; if(/^[ \t]*addr /)laddr=$2; if(/^[ \t]*type /)iftype=$2; if(/^[ \t]*channel /){ ch=$2; for(i=1;i<=NF;i++){ if($i~/^\(/){freq=$i; gsub(/[^0-9]/,"",freq)} if($i=="width:"){w=$(i+1); if(w~/^[0-9]+$/)width=w; else width=""} } gsub(/[^0-9]/,"",ch); has_info=1 } if(/^[ \t]*width:/){ for(i=1;i<=NF;i++) if($i=="width:"){w=$(i+1); if(w~/^[0-9]+$/)width=w; else width=""} } next } section=="survey"{ if(/^Survey data from/){ if(s_have)finish_survey(); s_have=1; s_blocks++; s_cur=""; s_inuse=0; s_noise=""; s_busy=0; s_busy_have=0; s_total=0; next } if(s_have&&/^[ \t]*frequency:/){ for(i=1;i<=NF;i++)if($i=="frequency:"){s_cur=$(i+1); gsub(/[^0-9]/,"",s_cur)} if($0~/\[in use\]/)s_inuse=1; next } if(s_have&&/^[ \t]*noise:/){ s_noise=$2; gsub(/[^0-9-]/,"",s_noise); next } if(s_have&&/^[ \t]*channel active time:/){ s_total=$4; gsub(/[^0-9]/,"",s_total); next } if(s_have&&/^[ \t]*channel busy time:/){ s_busy=$4; gsub(/[^0-9]/,"",s_busy); if(s_busy!="")s_busy_have=1; next } next } section=="stations"{ if(/^Station /){ if(st_have)finish_sta(); st_have=1; st_mac=$2; st_mesh=0; st_sig=""; next } if(st_have&&/^[ \t]*signal:/){ st_sig=$2; gsub(/[^0-9-]/,"",st_sig) } if(st_have&&/mesh plink:/&&/ESTAB/)st_mesh=1; next } END{ if(s_have)finish_survey(); if(st_have)finish_sta(); if(iftype=="mesh"&&laddr!="")print "ML",n,laddr; if(!has_info)exit; band="-"; if(freq>=2400&&freq<3000)band="2g"; else if(freq>=3000&&freq<5925)band="5g"; else if(freq>=5925)band="6g"; if(c_inuse||c_freq){noise=c_noise;busy=c_busy} else if(s_blocks==1){noise=f_noise;busy=f_busy} else {noise="-";busy="-"} if(noise=="")noise="-"; if(busy=="")busy="-"; if(ch=="")ch="-"; if(width=="")width="-"; if(band=="-"&&ch=="-")exit; if(iftype!="AP"||sta_ok!=1)clients="-"; else if(clients=="")clients=0; print "HR",(phy?phy:n),band,ch,width,noise,busy,clients,(iftype=="AP") }';
 elif [ -d $d/device ] && [ ! -d $d/dsa ] && [ x$(cat $d/type) = x1 ]; then
  printf 'P %s' $n; for f in carrier speed duplex statistics/rx_bytes statistics/tx_bytes address; do
   printf ' %s' $(cat $d/$f || echo -); done; echo;
  crc=; if [ -r "$d/statistics/rx_crc_errors" ]; then read -r crc < "$d/statistics/rx_crc_errors" || :; fi;
  case $crc in ''|*[!0-9]*) ;; *) echo "HCRC $n $crc";; esac;
 elif [ ! -d $d/bridge ] && [ x$(cat $d/type) = x1 ] && command -v batctl >/dev/null; then
  bi=$(batctl meshif $n if) && printf '%s\n' "$bi" | sed -n 's/: active$//p' | while read -r h; do case $h in ''|*[!a-zA-Z0-9_.-]*) continue;; esac; [ -d "/sys/class/net/$h/phy80211" ] || continue; read -r hm < /sys/class/net/$h/address && echo ML $h $hm; done;
 fi;
done | awk '$1!="HR" {print; next} {
 k=$2; if(!(k in row)) order[++count]=k;
 if(!(k in row)||($9&&!ap[k])) row[k]=k " " $3 " " $4 " " $5 " " $6 " " $7;
 if($9){ap[k]=1; if($8=="-")missing[k]=1; else clients[k]+=$8}
} END{for(i=1;i<=count;i++){k=order[i]; print "HR",row[k],(ap[k]&&!missing[k]?clients[k]+0:"-")}}';
set -- $(ip -4 route show default | awk '/^default /{c++; if($2~/^via$/ && $4~/^dev$/ && !/nexthop/){g=$3;d=$5}} END{if(c==1)print g,d}');
[ $# = 2 ] || exit 0;
b=$2; set -- $(awk -v g=$1 -v b=$2 '$1==g && $3~/^0x2$/ && $6==b{print $4}' /proc/net/arp);
[ $# = 1 ] || exit 0; g=$1; echo G $b $g;
v=; if [ -f /proc/net/vlan/$b ]; then
 v=$(awk '/VID:/{for(i=1;i<NF;i++) if($i~/^VID:$/)print $(i+1)}' /proc/net/vlan/$b);
 b=$(awk '/^Device:/{print $2}' /proc/net/vlan/$b); [ x$b != x ] && [ x$v != x ] || exit 0;
fi;
f=; if command -v bridge >/dev/null 2>&1; then
 f=$(bridge fdb show | awk -v m=$g -v b=$b -v v=$v 'tolower($1)==tolower(m) && $2~/^dev$/ && !/permanent|self|static/ {master=0; vlan=0; for(i=4;i<NF;i++){if($i~/^master$/ && $(i+1)==b) master=1; if($i~/^vlan$/) vlan=$(i+1)} if(master && (!v || vlan==v) && !seen[$3]++) print $3}');
elif [ -z "$v" ] && [ -r "/sys/class/net/$b/brforward" ] && command -v ucode >/dev/null 2>&1; then
 f=$(ucode -e 'import { readfile, lsdir } from "fs"; let b = ARGV[0], m = lc(ARGV[1]), p = {}, seen = {}; for (let n in (lsdir("/sys/class/net/" + b + "/brif") || [])) { let x = +trim(readfile("/sys/class/net/" + b + "/brif/" + n + "/port_no") || ""); if (x > 0) p[x] = n; } let raw = readfile("/sys/class/net/" + b + "/brforward") || ""; for (let i = 0; i + 16 <= length(raw); i += 16) { if (ord(raw, i + 7) || !(ord(raw, i + 8) | ord(raw, i + 9) | ord(raw, i + 10) | ord(raw, i + 11))) continue; let a = sprintf("%02x:%02x:%02x:%02x:%02x:%02x", ord(raw,i), ord(raw,i+1), ord(raw,i+2), ord(raw,i+3), ord(raw,i+4), ord(raw,i+5)); let no = ord(raw, i + 6) + (ord(raw, i + 12) << 8); if (a == m && p[no] && !seen[p[no]]) { seen[p[no]] = true; print(p[no] + "\n"); } }' "$b" "$g");
fi;
set -- $f;
for p do echo F $p; done;
if [ $# = 1 ] && [ -d "/sys/class/net/$1/phy80211" ]; then
 mp=$(iw dev "$1" mpp dump 2>/dev/null | awk -v m=$g 'tolower($1)==tolower(m){print $2; exit}');
 [ -n "$mp" ] || mp=$g;
 nh=$(iw dev "$1" mpath dump 2>/dev/null | awk -v d=$mp 'tolower($1)==tolower(d) && $2!="00:00:00:00:00:00"{for(i=4;i<=NF;i++) if($i~/^0x[0-9a-fA-F]*[13579bBdDfF]$/){print $2; exit}}');
 [ -n "$nh" ] && echo MH $1 $nh;
elif [ $# = 1 ] && command -v batctl >/dev/null; then
 b=$1; bv=;
 if [ -f "/proc/net/vlan/$1" ]; then
  bv=$(awk '/VID:/{for(i=1;i<NF;i++) if($i~/^VID:$/)print $(i+1)}' "/proc/net/vlan/$1");
  b=$(awk '/^Device:/{print $2}' "/proc/net/vlan/$1");
 else
  case $1 in *.*) b=${1%%.*}; case ${1#*.} in ''|*[!0-9]*) b=;; *) bv=${1#*.};; esac;; esac;
 fi;
 if [ -n "$b" ] && batctl meshif "$b" if >/dev/null && tg=$(batctl meshif "$b" tg -n) && orig=$(batctl meshif "$b" o -n); then
  via=$(printf '%s\n' "$tg" | awk -v m=$g -v bv="$bv" -v v="$v" '{gsub(/[][()]/," ")} $1=="*" && tolower($2)==tolower(m){if(bv!=""){if($3!=bv)next}else if(v!=""){if($3!=v && $3!="-1")next}else{if($3!="-1")next} if(bv=="" && v!="" && $3==v){if(ev!="" && tolower(ev)!=tolower($6)){ebad=1} ev=$6} else {if(rv!="" && tolower(rv)!=tolower($6)){rbad=1} rv=$6}} END{if(ev!=""){if(!ebad)print ev} else if(!rbad && rv!="")print rv}');
  set -- "$1" $(printf '%s\n' "$orig" | awk -v d=$via '{gsub(/[][()]/," ")} d!="" && $1=="*" && tolower($2)==tolower(d){if(nh!="" && (tolower(nh)!=tolower($5) || dev!=$6)){bad=1} dev=$6; nh=$5} END{if(!bad && dev!="" && nh!="")print dev,nh}');
  if [ $# = 3 ]; then
   echo MH $2 $3;
   if [ -d "/sys/class/net/$2/phy80211" ] && ! iw dev "$2" station dump >/dev/null 2>&1; then
    echo BM $1 $2 batctl;
   else
    echo BM $1 $2;
   fi;
  fi;
 fi;
fi;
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
confirm=/tmp/easywrt-ctl-@ID@.confirm
prev_wifi=/tmp/easywrt-ctl-@ID@.prev-wifi
prev_owned=/tmp/easywrt-ctl-@ID@.prev-owned
rolledback=/tmp/easywrt-ctl-@ID@.rolledback
confirm_timeout=90
lock=$confirm.lock
kept=$confirm.kept
write_tmp() {
    src=$1 dst=$2
    [ ! -L "$dst" ] || return 1
    t=$(mktemp /tmp/.easywrt-ctl.XXXXXX) || return 1
    if ! cp "$src" "$t" || ! chmod 600 "$t" || ! mv "$t" "$dst"; then rm -f "$t"; return 1; fi
    return 0
}
is_timer_pid() {
    case $1 in ''|*[!0-9]*) return 1;; esac
    if [ -r "/proc/$1/cmdline" ]; then
        tr '\000' ' ' < "/proc/$1/cmdline" 2>/dev/null | grep -Fq "easywrt-ctl-@ID@"
        return $?
    fi
    ps -o args= -p "$1" 2>/dev/null | grep -Fq "easywrt-ctl-@ID@"
}
is_pending() {
    [ -f "$confirm" ] && [ ! -L "$confirm" ] && [ -f "$prev_wifi" ] && [ ! -L "$prev_wifi" ] && [ ! -L "$prev_owned" ] || return 1
    p_pid= p_tok=
    read -r p_pid p_tok < "$confirm" 2>/dev/null || return 1
    case $p_tok in ''|*[!0-9a-f]*) return 1;; esac
    [ "${#p_tok}" -eq 64 ]
}
cancel_timer_only() {
    pid= tok=
    if [ -f "$confirm" ] && [ ! -L "$confirm" ]; then
        read -r pid tok < "$confirm" 2>/dev/null || :
    fi
    rm -f "$confirm"
    case $tok in ''|*[!0-9a-f]*) return 0;; esac
    [ "${#tok}" -eq 64 ] || return 0
    if is_timer_pid "$pid"; then
        kill "$pid" 2>/dev/null || :
    fi
    return 0
}
cancel_pending() {
    cancel_timer_only
    rm -f "$prev_wifi" "$prev_owned"
    return 0
}
arm_rollback() {
    token=$(dd if=/dev/urandom bs=16 count=1 2>/dev/null | sha256sum | awk '{print $1}')
    case $token in ''|*[!0-9a-f]*) return 1;; esac
    [ "${#token}" -eq 64 ] || return 1
    [ ! -L "$confirm" ] || return 1
    (
        trap - EXIT
        trap '' HUP
        set +e
        sleep "$confirm_timeout" &
        spid=$!
        trap 'kill "$spid" 2>/dev/null; exit 0' TERM
        wait "$spid" || exit 0
        while ! mkdir "$lock" 2>/dev/null; do
            [ -f "$confirm" ] || exit 0
            sleep 1
        done
        trap 'rmdir "$lock"' EXIT
        [ -f "$confirm" ] && [ ! -L "$confirm" ] || exit 0
        cur_pid= cur_tok=
        read -r cur_pid cur_tok < "$confirm" 2>/dev/null || exit 0
        [ "$cur_tok" = "$token" ] || exit 0
        trap '' TERM
        [ ! -L "$rolledback" ] && : > "$rolledback" 2>/dev/null || :
        rm -f "$confirm"
        if [ -f "$prev_wifi" ] && [ ! -L "$prev_wifi" ]; then
            if [ -f "$prev_owned" ] && [ ! -L "$prev_owned" ]; then
                set_owned "$prev_owned" || :
            fi
            install_config "$prev_wifi" || :
        fi
        rm -f "$prev_wifi" "$prev_owned"
    ) </dev/null >/dev/null 2>&1 &
    timer_pid=$!
    t=$(mktemp /tmp/.easywrt-ctl.XXXXXX) || { kill "$timer_pid" 2>/dev/null || :; return 1; }
    if ! printf '%s %s\n' "$timer_pid" "$token" > "$t" || ! chmod 600 "$t" || ! mv "$t" "$confirm"; then
        rm -f "$t"
        kill "$timer_pid" 2>/dev/null || :
        return 1
    fi
    return 0
}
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
write_config() {
    src=$1
    new=$(mktemp /etc/config/.wireless.XXXXXX) || return 1
    if ! cp "$src" "$new" || ! chmod 600 "$new" || ! mv "$new" "$wifi"; then
        rm -f "$new"
        return 1
    fi
    return 0
}
install_config() {
    write_config "$1" || return 1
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
    dd of="$tmp" bs=1 count=8193 2>/dev/null || exit 1
    size=$(wc -c < "$tmp")
    [ "$size" -gt 0 ] && [ "$size" -le 8192 ] || exit 1
    # read skips unterminated records and folds consecutive tabs.
    [ "$(tail -c 1 "$tmp" | wc -l)" -eq 1 ] || exit 1
    awk -F '\t' 'NR > 1 && (($1 == "D" ? NF != 7 : NF != 5) || /\t\t/ || /^\t/) { exit 1 }' "$tmp" || exit 1
    if [ -f "$owned" ] && [ ! -L "$owned" ]; then cp "$owned" "$work/owned" || exit 1; else : > "$work/owned"; fi
    {
        IFS= read -r header || exit 1
        [ "$header" = 'EASYWRT-WIFI 1' ] || exit 1
        count=0; seen=' '; seen_opts=' '
        while IFS='	' read -r tag f2 f3 f4 f5 f6 f7 extra; do
            case $tag in
                D)
                    def=$f2 band=$f3 net=$f4 enc=$f5 ssid=$f6 key=$f7
                    [ -z "${extra-}" ] || exit 1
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
                    ;;
                O)
                    def=$f2 band=$f3 opt=$f4 val=$f5
                    [ -z "${f6-}" ] && [ -z "${f7-}" ] && [ -z "${extra-}" ] || exit 1
                    printf '%s' "$def" | LC_ALL=C grep -Eq '^[a-z0-9_]{1,16}$' || exit 1
                    case $band in 2g|5g|6g) ;; *) exit 1;; esac
                    case $opt in isolate|ieee80211k|bss_transition) ;; *) exit 1;; esac
                    case $val in 0|1) ;; *) exit 1;; esac
                    sec="ew_${def}_${band}"
                    case $seen in *" $sec "*) ;; *) exit 1;; esac
                    case $seen_opts in *" $sec.$opt "*) exit 1;; esac
                    seen_opts="$seen_opts$sec.$opt "
                    ;;
                *)
                    exit 1
                    ;;
            esac
        done
    } < "$tmp"
    [ "$count" -gt 0 ] || exit 1
    applied=0; skipped=0
    {
        IFS= read -r header || exit 1
        while IFS='	' read -r tag f2 f3 f4 f5 f6 f7 extra; do
            case $tag in
                D)
                    def=$f2 band=$f3 net=$f4 enc=$f5 ssid=$f6 key=$f7
                    sec="ew_${def}_${band}"
                    r=$(radio_for_band "$band" || : )
                    if [ -z "$r" ]; then skipped=$((skipped+1)); continue; fi
                    u set wireless.$sec=wifi-iface
                    u set wireless.$sec.device="$r"
                    u set wireless.$sec.mode=ap
                    u set wireless.$sec.ssid="$ssid"
                    u set wireless.$sec.network="$net"
                    u set wireless.$sec.disabled=0
                    u delete wireless.$sec.isolate 2>/dev/null || :
                    u delete wireless.$sec.ieee80211k 2>/dev/null || :
                    u delete wireless.$sec.bss_transition 2>/dev/null || :
                    case $enc in
                        none|owe) u set wireless.$sec.encryption="$enc"; u delete wireless.$sec.key 2>/dev/null || :;;
                        *) u set wireless.$sec.encryption="$enc"; u set wireless.$sec.key="$key";;
                    esac
                    applied=$((applied+1))
                    ;;
                O)
                    def=$f2 band=$f3 opt=$f4 val=$f5
                    sec="ew_${def}_${band}"
                    r=$(radio_for_band "$band" || : )
                    [ -n "$r" ] || continue
                    if [ "$val" = 1 ]; then
                        u set wireless.$sec.$opt=1
                    else
                        u delete wireless.$sec.$opt 2>/dev/null || :
                    fi
                    ;;
            esac
        done
    } < "$tmp"
    [ "$applied" -gt 0 ] || exit 1
    u commit wireless
    [ -s "$work/wireless" ] || exit 1
    cp "$wifi" "$work/prev" || exit 1
    if [ -f "$owned" ] && [ ! -L "$owned" ]; then cp "$owned" "$work/prev-owned" || exit 1; else : > "$work/prev-owned"; fi
    mkdir "$lock" || exit 1
    trap 'rmdir "$lock"; rm -rf "$work"' EXIT
    rm -f "$kept"
    old_pid=
    had_pending=0
    if is_pending; then
        had_pending=1
        read -r old_pid old_tok < "$confirm" 2>/dev/null || old_pid=
    else
        cancel_pending
        if ! write_tmp "$work/prev" "$prev_wifi" || ! write_tmp "$work/prev-owned" "$prev_owned"; then
            rm -f "$prev_wifi" "$prev_owned"
            exit 1
        fi
    fi
    rm -f "$rolledback"
    if ! set_owned "$work/owned"; then
        [ "$had_pending" = 1 ] || rm -f "$prev_wifi" "$prev_owned"
        exit 1
    fi
    if ! write_config "$work/wireless"; then
        set_owned "$work/prev-owned" || :
        [ "$had_pending" = 1 ] || rm -f "$prev_wifi" "$prev_owned"
        exit 1
    fi
    if ! arm_rollback; then
        set_owned "$work/prev-owned" || :
        write_config "$work/prev" || :
        [ "$had_pending" = 1 ] || rm -f "$confirm" "$prev_wifi" "$prev_owned"
        exit 1
    fi
    if [ "$had_pending" = 1 ] && is_timer_pid "$old_pid"; then
        kill "$old_pid" 2>/dev/null || :
    fi
    # A hung or killed reload must not hold the rollback lock.
    rmdir "$lock"
    trap 'rm -rf "$work"' EXIT
    if ! wifi reload >/dev/null 2>&1; then
        mkdir "$lock" || exit 1
        trap 'rmdir "$lock"; rm -rf "$work"' EXIT
        is_pending && [ "$p_tok" = "$token" ] || exit 1
        set_owned "$work/prev-owned" || :
        install_config "$work/prev" || :
        [ "$had_pending" = 1 ] || cancel_pending
        exit 1
    fi
    echo "OK $applied $skipped $token"
}
keep_wifi() {
    case $1 in ''|*[!0-9a-f]*) exit 1;; esac
    [ "${#1}" -eq 64 ] || exit 1
    mkdir "$lock" || exit 1
    trap 'rmdir "$lock"' EXIT
    [ ! -L "$confirm" ] && [ ! -L "$rolledback" ] && [ ! -L "$prev_wifi" ] || exit 1
    [ ! -e "$rolledback" ] || exit 1
    if [ ! -e "$confirm" ]; then
        [ ! -e "$prev_wifi" ] && [ "$(cat "$kept" 2>/dev/null)" = "$1" ] || exit 1
        echo KEPT
        return 0
    fi
    [ -f "$confirm" ] || exit 1
    pid= tok=
    read -r pid tok < "$confirm" 2>/dev/null || exit 1
    case $tok in ''|*[!0-9a-f]*) exit 1;; esac
    [ "$tok" = "$1" ] || exit 1
    (set -C; printf '%s\n' "$tok" > "$kept") || exit 1
    cancel_timer_only
    [ ! -e "$rolledback" ] || exit 1
    rm -f "$prev_wifi" "$prev_owned"
    echo KEPT
}
kick_client() {
    mac=$1
    case $mac in ''|*[!0-9a-fA-F:]*) exit 1;; esac
    [ "${#mac}" -eq 17 ] || exit 1
    printf '%s\n' "$mac" | LC_ALL=C grep -Eq '^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$' || exit 1
    mac=$(printf '%s' "$mac" | LC_ALL=C tr 'A-F' 'a-f')
    [ "$mac" != '00:00:00:00:00:00' ] && [ "$mac" != 'ff:ff:ff:ff:ff:ff' ] || exit 1
    found=0; kicked=0
    for ap in $(/bin/ubus list 'hostapd.*' 2>/dev/null || :); do
        case $ap in hostapd.*) ;; *) continue;; esac
        case $ap in *[!a-zA-Z0-9_.-]*) continue;; esac
        clients=$(/bin/ubus -S call "$ap" get_clients 2>/dev/null || :)
        if printf '%s\n' "$clients" | LC_ALL=C grep -Fqi "\"$mac\""; then
            found=1
            if /bin/ubus -S call "$ap" del_client "{\"addr\":\"$mac\",\"reason\":5,\"deauth\":true,\"ban_time\":0}" >/dev/null 2>&1; then
                kicked=1
            fi
        fi
    done
    if [ "$kicked" = 1 ]; then
        echo KICKED
    elif [ "$found" = 1 ]; then
        exit 1
    else
        echo NOT_FOUND
    fi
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
    mkdir "$lock" || exit 1
    trap 'rmdir "$lock"; rm -rf "$work"' EXIT
    cp "$wifi" "$work/prev" || exit 1
    if ! install_config "$tmp"; then
        install_config "$work/prev" || :
        exit 1
    fi
    cancel_pending
    rm -f "$rolledback" "$kept"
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
    easywrt-ctl:keep:*) keep_wifi "${SSH_ORIGINAL_COMMAND#easywrt-ctl:keep:}"; exit 0;;
    easywrt-ctl:rollback) rollback_wifi; exit 0;;
    easywrt-ctl:kick:*) kick_client "${SSH_ORIGINAL_COMMAND#easywrt-ctl:kick:}"; exit 0;;
    *) exit 1;;
esac
CTL
    mv "$tmp" /etc/dropbear/easywrt-ctl-@ID@
else
    rm -f /etc/dropbear/easywrt-ctl-@ID@ /etc/dropbear/easywrt-ctl-@ID@.backups /etc/dropbear/easywrt-ctl-@ID@.owned /tmp/easywrt-ctl-@ID@.confirm /tmp/easywrt-ctl-@ID@.confirm.kept /tmp/easywrt-ctl-@ID@.prev-wifi /tmp/easywrt-ctl-@ID@.prev-owned /tmp/easywrt-ctl-@ID@.rolledback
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
