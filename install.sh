#!/bin/sh
# Run over SSH on persistent OpenWrt. No firmware or board changes.
set -eu

version=1.1.0-r40
lock=/tmp/easywrt-install.pid
if [ "${1:-}" = --version ]; then
    echo "$version"
    exit 0
fi

fail() { echo "EasyWRT: $*" >&2; exit 1; }

release_lock() {
    if [ "$(readlink "$lock" 2>/dev/null)" = "$$" ]; then
        rm -f "$lock"
    fi
}

installed() {
    if [ "$pm" = apk ]; then
        apk info -e "$1" >/dev/null 2>&1
    else
        opkg status "$1" | grep -q '^Status: .* installed$'
    fi
}

core_packages='ucode-mod-uloop ucode-mod-socket ucode-mod-rtnl ucode-mod-digest ucode-mod-nl80211 curl ca-bundle'
feeds_refreshed=0

# Order matters: Cloud History needs Log Storage first.
plugin_ids='speedtest adguard usteer traffic latency clientid chanai dns-activity history analytics storage cloud sqm'

plugin_package() {
    case "$1" in
        speedtest) echo easywrt-addon-speedtest ;;
        adguard) echo easywrt-addon-adguard ;;
        usteer) echo easywrt-addon-usteer ;;
        traffic) echo easywrt-addon-traffic ;;
        latency) echo easywrt-addon-latency ;;
        clientid) echo easywrt-addon-clientid ;;
        chanai) echo easywrt-addon-chanai ;;
        dns-activity) echo easywrt-addon-dns-activity ;;
        history) echo easywrt-addon-history ;;
        analytics) echo easywrt-addon-analytics ;;
        cloud) echo easywrt-addon-cloud ;;
        storage) echo easywrt-addon-storage ;;
        sqm) echo easywrt-addon-sqm ;;
    esac
}

plugin_name() {
    case "$1" in
        speedtest) echo 'Speed Test' ;;
        adguard) echo 'AdGuard Home' ;;
        usteer) echo 'uSteer' ;;
        traffic) echo 'Traffic Analytics' ;;
        latency) echo 'Internet Quality' ;;
        clientid) echo 'Device Identification' ;;
        chanai) echo 'Channel AI' ;;
        dns-activity) echo 'DNS Activity' ;;
        history) echo 'Traffic History' ;;
        analytics) echo 'Network Analytics' ;;
        cloud) echo 'Cloud History' ;;
        storage) echo 'Log Storage' ;;
        sqm) echo 'Smart Queue' ;;
    esac
}

valid_plugin() {
    case " $plugin_ids " in *" $1 "*) return 0 ;; *) return 1 ;; esac
}

missing_packages() {
    missing=
    for pkg in "$@"; do
        installed "$pkg" || missing="${missing:+$missing }$pkg"
    done
    printf '%s' "$missing"
}

feature_packages() {
    case "$1" in
        live) echo 'ucode-mod-uloop' ;;
        clients) echo 'ucode-mod-socket ucode-mod-uloop ucode-mod-rtnl ucode-mod-digest' ;;
        activity) echo 'nlbwmon luci-app-nlbwmon' ;;
        history) echo 'luci-app-statistics rrdtool1 collectd-mod-interface collectd-mod-rrdtool' ;;
        measurements) echo 'ucode-mod-socket curl' ;;
        channels) echo 'ucode-mod-uloop ucode-mod-nl80211' ;;
    esac
}

feature_label() {
    case "$1" in
        live) echo 'Live traffic stream' ;;
        clients) echo 'Client identification' ;;
        activity) echo 'Activity and Data Usage' ;;
        history) echo 'Historical throughput' ;;
        measurements) echo 'Speed tests and latency' ;;
        channels) echo 'Channel AI' ;;
    esac
}

feature_installed() {
    case "$1" in
        live) return 0 ;;
        clients) installed easywrt-addon-clientid ;;
        activity) installed easywrt-addon-traffic ;;
        history) installed easywrt-addon-history ;;
        measurements) installed easywrt-addon-latency || installed easywrt-addon-speedtest ;;
        channels) installed easywrt-addon-chanai ;;
        adguard) installed easywrt-addon-adguard ;;
        *) return 1 ;;
    esac
}

feature_summary() {
    report=
    if command -v ubus >/dev/null 2>&1; then
        report=$(ubus call easywrt dependencies 2>/dev/null) || report=
    fi
    compact=$(printf '%s' "$report" | tr -d '\r\n\t ')
    report_ok=0
    case "$compact" in *'"missing"'*'{'*) report_ok=1 ;; esac
    unavailable=0
    for feature in live clients activity history measurements channels; do
        feature_installed "$feature" || continue
        case "$compact" in
            *"\"$feature\":"*) report_has=1 ;;
            *) report_has=0 ;;
        esac
        if [ "$report_ok" = 1 ] && [ "$report_has" = 1 ]; then
            missing=$(printf '%s\n' "$compact" | sed -n 's/.*"'"$feature"'":\[\([^]]*\)\].*/\1/p' |
                tr ',' '\n' | sed -n 's/^[[:space:]]*"\([^"]*\)"[[:space:]]*$/\1/p' | tr '\n' ' ')
            missing=${missing% }
        else
            missing=$(missing_packages $(feature_packages "$feature"))
        fi
        if [ -n "$missing" ]; then
            echo "EasyWRT: Unavailable $(feature_label "$feature"): missing $missing"
            unavailable=1
        fi
    done
    # The AdGuard plugin installs and starts AdGuard Home from its own page.
    if feature_installed adguard && ! installed adguardhome; then
        echo 'EasyWRT: Set up AdGuard Home in Settings > AdGuard Home.'
    fi
    if [ "$unavailable" = 1 ]; then
        echo 'EasyWRT: Recovery: install the missing packages with the OpenWrt package manager (Settings > Management > Feature dependencies).'
    else
        echo 'EasyWRT: All installed plugin dependencies are available.'
    fi
}

ensure_core_deps() {
    missing=$(missing_packages $core_packages)
    [ -n "$missing" ] || return 0
    echo "EasyWRT: Installing missing core runtime packages: $missing"
    if [ "$feeds_refreshed" != 1 ]; then
        if "$pm" update; then
            feeds_refreshed=1
        else
            echo "EasyWRT: Could not refresh $pm feeds. Continuing without missing runtime packages: $missing" >&2
            return 0
        fi
    fi
    changed_module=0
    for pkg in $missing; do
        if [ "$pm" = apk ]; then
            apk add "$pkg" || { echo "EasyWRT: Core runtime package unavailable: $pkg" >&2; continue; }
        else
            opkg install "$pkg" || { echo "EasyWRT: Core runtime package unavailable: $pkg" >&2; continue; }
        fi
        case "$pkg" in ucode-mod-*) changed_module=1 ;; esac
    done
    if [ "$changed_module" = 1 ]; then
        rm -f /tmp/luci-indexcache* /tmp/luci-modulecache/* 2>/dev/null || :
        if [ -x /etc/init.d/rpcd ] && /etc/init.d/rpcd reload; then
            echo 'EasyWRT: Reloaded rpcd. Refresh the router web interface.'
        else
            echo 'EasyWRT: Could not reload rpcd. Run /etc/init.d/rpcd reload or restart the router, then refresh.'
        fi
    fi
}

bootstrap_files() {
    for asset in /usr/share/ucode/luci/template/themes/bootstrap/header.ut \
        /usr/share/ucode/luci/template/themes/bootstrap/footer.ut \
        /www/luci-static/bootstrap/cascade.css /www/luci-static/resources/menu-bootstrap.js; do
        [ -s "$asset" ] || return 1
    done
}

ensure_bootstrap() {
    pkg=luci-theme-bootstrap
    if ! installed "$pkg" || ! bootstrap_files; then
        echo "EasyWRT: Installing or repairing Bootstrap through $pm..."
        "$pm" update || fail "Could not refresh $pm feeds. Check network, clock and feed settings."
        feeds_refreshed=1
        if installed "$pkg"; then
            if [ "$pm" = apk ]; then apk fix --reinstall "$pkg"; else opkg --force-reinstall install "$pkg"; fi
        else
            if [ "$pm" = apk ]; then apk add "$pkg"; else opkg install "$pkg"; fi
        fi || fail "Could not install $pkg from the configured feeds."
    fi
    installed "$pkg" && bootstrap_files || fail 'Bootstrap is incomplete. Modern ucode LuCI is required.'
    if [ "$(uci -q get luci.themes.Bootstrap)" != /luci-static/bootstrap ]; then
        uci -q get luci.themes >/dev/null || uci set luci.themes=internal
        uci set luci.themes.Bootstrap=/luci-static/bootstrap
        uci commit luci
    fi
}

uplink_devices() {
    ipv4=
    ipv6=
    if command -v ip >/dev/null 2>&1; then
        ipv4=$(ip -4 route show default 2>/dev/null | awk '
            $1 == "default" { for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); break } }')
        ipv6=$(ip -6 route show default 2>/dev/null | awk '
            $1 == "default" { for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); break } }')
    fi
    route_file=${PROC_NET_ROUTE:-/proc/net/route}
    if [ -z "$ipv4" ] && [ -r "$route_file" ]; then
        ipv4=$(awk '
            NR > 1 && $2 == "00000000" && $8 == "00000000" && $1 != "lo" &&
            substr($4, length($4), 1) ~ /[13579bdfBDF]/ { print $1 }' "$route_file" 2>/dev/null)
    fi
    route6_file=${PROC_NET_IPV6_ROUTE:-/proc/net/ipv6_route}
    if [ -z "$ipv6" ] && [ -r "$route6_file" ]; then
        ipv6=$(awk '
            function hex(s, i, c, v, n) {
                n = 0
                for (i = 1; i <= length(s); i++) {
                    c = substr(s, i, 1)
                    v = index("0123456789abcdef", tolower(c)) - 1
                    if (v < 0) return -1
                    n = n * 16 + v
                }
                return n
            }
            $1 == "00000000000000000000000000000000" && $2 == "00" && $10 != "" && $10 != "lo" {
                f = hex($9)
                if (f < 0 || f % 2 == 0 || int(f / 512) % 2 == 1) next
                print $10
            }' "$route6_file" 2>/dev/null)
    fi
    devices=$( { printf '%s\n' $ipv4; printf '%s\n' $ipv6; } |
        awk 'NF && $1 != "lo" && !seen[$1]++ { printf "%s%s", sep, $1; sep = " " }')
    lan=$(ubus call network.interface.lan status 2>/dev/null | jsonfilter -e '@.l3_device' -e '@.device' 2>/dev/null | head -n 1) || lan=
    if [ -n "$lan" ] && [ "${devices%% *}" = "$lan" ]; then
        # Like the dashboard, prefer the physical port only when exactly one is up.
        ports=$(ubus call luci getBuiltinEthernetPorts 2>/dev/null | jsonfilter -e '@.result[*].device' 2>/dev/null) || ports=
        if [ -z "$ports" ]; then
            ports=$(ls /sys/class/net 2>/dev/null | grep -E '^(lan|wan)[0-9]*$') || ports=
            [ -n "$ports" ] || ports=$(ls /sys/class/net 2>/dev/null | grep -E '^(eth[0-9]+|en[opsx][[:alnum:]_]+)$') || ports=
        fi
        up=
        for port in $ports; do
            case "$port" in *[!a-zA-Z0-9_.-]*) continue ;; esac
            [ "$(cat "/sys/class/net/$port/carrier" 2>/dev/null)" = 1 ] || continue
            if [ -n "$up" ]; then up=; break; fi
            up=$port
        done
        [ -z "$up" ] || devices="$up $devices"
    fi
    printf '%s' "$devices"
}

check_internet() {
    routes=$(uplink_devices)
    if [ -z "$routes" ]; then
        fail 'No Internet route. Connect the WAN or set a gateway, then run the installer again.'
    fi
    echo "EasyWRT: Internet connection via $routes."
}

# Also embedded in the History package by packaging/build-pilot.py.
write_history_hook() (
    hook=$1/iface/95-easywrt-history
    if [ -L "$hook" ] || { [ -e "$hook" ] && ! grep -qx '# Managed by EasyWRT' "$hook"; }; then
        echo "EasyWRT: History hook not updated: $hook is not managed by EasyWRT." >&2
        return 1
    fi
    mkdir -p "$1/iface" 2>/dev/null || :
    tmp=$(mktemp "$1/.history.XXXXXX") || {
        echo 'EasyWRT: Could not write the history hook.' >&2
        return 1
    }
    trap 'rm -f "$tmp"' EXIT
    cat > "$tmp" <<'HISTORY' || return 1
# Managed by EasyWRT
(
    case "${ACTION:-}" in install|setup|ifup|ifupdate|ifdown) ;; *) exit 0 ;; esac
    [ -f /www/luci-static/resources/cortex/history.js ] || exit 0
    service=/etc/init.d/luci_statistics
    [ -x "$service" ] || exit 0
    set -f
    ipv4=
    ipv6=
    if command -v ip >/dev/null 2>&1; then
        ipv4=$(ip -4 route show default 2>/dev/null | awk '
            $1 == "default" { for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); break } }')
        ipv6=$(ip -6 route show default 2>/dev/null | awk '
            $1 == "default" { for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); break } }')
    fi
    route_file=${PROC_NET_ROUTE:-/proc/net/route}
    if [ -z "$ipv4" ] && [ -r "$route_file" ]; then
        ipv4=$(awk '
            NR > 1 && $2 == "00000000" && $8 == "00000000" && $1 != "lo" &&
            substr($4, length($4), 1) ~ /[13579bdfBDF]/ { print $1 }' "$route_file" 2>/dev/null)
    fi
    route6_file=${PROC_NET_IPV6_ROUTE:-/proc/net/ipv6_route}
    if [ -z "$ipv6" ] && [ -r "$route6_file" ]; then
        ipv6=$(awk '
            function hex(s, i, c, v, n) {
                n = 0
                for (i = 1; i <= length(s); i++) {
                    c = substr(s, i, 1)
                    v = index("0123456789abcdef", tolower(c)) - 1
                    if (v < 0) return -1
                    n = n * 16 + v
                }
                return n
            }
            $1 == "00000000000000000000000000000000" && $2 == "00" && $10 != "" && $10 != "lo" {
                f = hex($9)
                if (f < 0 || f % 2 == 0 || int(f / 512) % 2 == 1) next
                print $10
            }' "$route6_file" 2>/dev/null)
    fi
    devices=$( { printf '%s\n' $ipv4; printf '%s\n' $ipv6; } |
        awk 'NF && $1 != "lo" && !seen[$1]++ { printf "%s%s", sep, $1; sep = " " }')
    [ -n "$devices" ] || { echo 'EasyWRT: History not verified: no Internet route yet.'; exit 0; }
    route_first=${devices%% *}
    dashboard_device() {
        case "$1" in ''|*[!a-zA-Z0-9_.-]*) printf '%s' "$1"; return ;; esac
        dd=$(ubus call network.interface dump 2>/dev/null |
            jsonfilter -e "@.interface[@.l3_device='$1'].device" 2>/dev/null | head -n 1) || dd=
        case "$dd" in ''|@*|*[!a-zA-Z0-9_.-]*) dd= ;; esac
        printf '%s' "${dd:-$1}"
    }
    bridge=
    lan=$(ubus call network.interface.lan status 2>/dev/null | jsonfilter -e '@.l3_device' -e '@.device' 2>/dev/null | head -n 1) || lan=
    if [ -n "$lan" ] && [ "${devices%% *}" = "$lan" ]; then
        # Like the dashboard, prefer the physical port only when exactly one is up.
        ports=$(ubus call luci getBuiltinEthernetPorts 2>/dev/null | jsonfilter -e '@.result[*].device' 2>/dev/null) || ports=
        if [ -z "$ports" ]; then
            ports=$(ls /sys/class/net 2>/dev/null | grep -E '^(lan|wan)[0-9]*$') || ports=
            [ -n "$ports" ] || ports=$(ls /sys/class/net 2>/dev/null | grep -E '^(eth[0-9]+|en[opsx][[:alnum:]_]+)$') || ports=
        fi
        up=
        for port in $ports; do
            case "$port" in *[!a-zA-Z0-9_.-]*) continue ;; esac
            [ "$(cat "/sys/class/net/$port/carrier" 2>/dev/null)" = 1 ] || continue
            if [ -n "$up" ]; then up=; break; fi
            up=$port
        done
        if [ -n "$up" ]; then
            devices="$up $devices"
            bridge=$lan
        fi
    fi
    # The dashboard reads the netifd interface device, which differs on PPPoE (wan vs pppoe-wan).
    for dev in $devices; do
        dash=$(dashboard_device "$dev")
        case " $devices " in *" $dash "*) ;; *) devices="$devices $dash" ;; esac
    done
    key=luci_statistics.collectd_interface
    if [ -n "$(uci changes luci_statistics 2>/dev/null)" ]; then
        { [ "$ACTION" = install ] || [ "$ACTION" = setup ]; } && echo 'EasyWRT: History not configured: luci_statistics has pending changes.'
        exit 1
    fi
    if [ "$(uci -q get "$key.enable")" != 1 ]; then
        { [ "$ACTION" = install ] || [ "$ACTION" = setup ]; } && echo 'EasyWRT: History not configured: interface collection is turned off in Statistics.'
        exit 1
    fi
    if [ "$(uci -q get luci_statistics.collectd_rrdtool.enable)" != 1 ]; then
        { [ "$ACTION" = install ] || [ "$ACTION" = setup ]; } && echo 'EasyWRT: History not configured: history storage (RRDtool) is turned off in Statistics.'
        exit 1
    fi
    old=$(uci -q get "$key.Interfaces") || old=
    ignore=$(uci -q get "$key.IgnoreSelected") || ignore=0
    excluded() {
        case "$ignore" in 0|false|no|off) return 1 ;; esac
        [ -n "$old" ] || return 1
        case " $old " in *" $1 "*) return 0 ;; esac
        return 1
    }
    is_list=0
    if uci -q export luci_statistics 2>/dev/null | grep -Eq '^[[:space:]]*list[[:space:]]+Interfaces([[:space:]]|$)'; then
        is_list=1
    fi
    list=$old
    first=
    for dev in $devices; do
        case "$dev" in ''|*[!a-zA-Z0-9_.-]*) continue ;; esac
        first=${first:-$dev}
        # An empty list collects all interfaces. Never override an exclusion list.
        [ -n "$old" ] || continue
        case "$ignore" in 0|false|no|off) ;; *) continue ;; esac
        case " $list " in *" $dev "*) ;; *) list="${list:+$list }$dev" ;; esac
    done
    [ -n "${first:-}" ] || { echo 'EasyWRT: History not verified: no valid uplink interface.'; exit 0; }
    if [ "$old" != "$list" ]; then
        uci -q delete "$key.Interfaces" || :
        if [ "$is_list" = 1 ]; then
            for dev in $list; do uci add_list "$key.Interfaces=$dev" || exit 1; done
        else
            uci set "$key.Interfaces=$list" || exit 1
        fi
        uci commit luci_statistics || exit 1
        "$service" restart || exit 1
    elif { [ "$ACTION" = install ] || [ "$ACTION" = setup ]; } && ! /etc/init.d/collectd running; then
        if ! "$service" start && [ "$ACTION" = setup ]; then
            echo 'EasyWRT: History not configured: collectd could not be started.'
            exit 1
        fi
    fi
    [ "$ACTION" = install ] || [ "$ACTION" = setup ] || exit 0
    "$service" enabled || "$service" enable || :
    [ "$ACTION" = install ] || exit 0
    if ! /etc/init.d/collectd running; then
        echo 'EasyWRT: History not verified: collectd is not running.'
        exit 1
    fi
    verify_first=$(dashboard_device "$first")
    for dev in $route_first $verify_first $bridge; do
        [ -n "$dev" ] || continue
        if excluded "$dev"; then
            echo "EasyWRT: History not verified: $dev is excluded from interface collection in Statistics."
            exit 1
        fi
    done
    host=$(uci -q get luci_statistics.collectd.Hostname) || host=
    [ -n "$host" ] || host=$(uci -q get system.@system[0].hostname) || host=
    [ -n "$host" ] || host=$(uname -n)
    datadir=$(uci -q get luci_statistics.collectd_rrdtool.DataDir) || datadir=
    [ -n "$datadir" ] || datadir=/tmp/rrd
    # collectd may create the archive a little later: keep retrying while it is absent.
    archive_ready() {
        [ -f "$datadir/$host/interface-$1/if_octets.rrd" ] &&
        rrdtool fetch "$datadir/$host/interface-$1/if_octets.rrd" AVERAGE -s -1h -r 60 2>/dev/null |
            awk -v now="$(date +%s)" '$1+0 >= now-180 && $2 ~ /^[0-9]/ && $3 ~ /^[0-9]/ {n++} END {exit n < 3}'
    }
    echo "EasyWRT: Checking traffic samples on ${verify_first}..."
    for attempt in 1 2 3 4 5 6; do
        if archive_ready "$verify_first" && { [ -z "$bridge" ] || archive_ready "$bridge"; }; then
            echo "EasyWRT: Traffic history verified on $verify_first."
            exit 0
        fi
        [ "$attempt" = 6 ] || sleep 30
    done
    for dev in $verify_first $bridge; do
        [ -f "$datadir/$host/interface-$dev/if_octets.rrd" ] || {
            echo "EasyWRT: History not verified: RRD file missing for $dev."
            exit 1
        }
    done
    echo "EasyWRT: History not verified: no recent traffic samples on $verify_first."
    exit 1
)
HISTORY
    if ! cmp -s "$tmp" "$hook"; then
        chmod 644 "$tmp" && mv "$tmp" "$hook" || {
            echo 'EasyWRT: Could not write the history hook.' >&2
            return 1
        }
    fi
)

setup_history() (
    write_history_hook /etc/hotplug.d || return 1
    hook=/etc/hotplug.d/iface/95-easywrt-history
    if installed easywrt-addon-history &&
        [ -z "$(missing_packages $(feature_packages history))" ]; then
        ACTION=install sh "$hook" || return 1
    fi
)

plugin_feed_packages() {
    case "$1" in
        # AdGuard Home itself is set up from the AdGuard plugin page.
        traffic) feature_packages activity ;;
        latency|speedtest) feature_packages measurements ;;
        clientid) feature_packages clients ;;
        chanai) feature_packages channels ;;
        history) feature_packages history ;;
        cloud) echo 'curl' ;;
        *) : ;;
    esac
}

plugin_is_installed() {
    id=$1
    if [ -n "${plugin_inventory:-}" ]; then
        val=$(printf '%s' "$plugin_inventory" |
            jsonfilter -e "@.packages[@.id='$id'].installed" 2>/dev/null) || val=
        case "$val" in
            true) return 0 ;;
            false) return 1 ;;
        esac
    fi
    installed "$(plugin_package "$id")"
}

plugin_display_name() {
    id=$1
    if [ -n "${plugin_inventory:-}" ]; then
        name=$(printf '%s' "$plugin_inventory" |
            jsonfilter -e "@.packages[@.id='$id'].name" 2>/dev/null) || name=
        if [ -n "$name" ]; then
            printf '%s' "$name"
            return 0
        fi
    fi
    plugin_name "$id"
}

parse_plugin_selection() {
    raw=$1
    parsed_plugins=
    raw=$(printf '%s' "$raw" | tr ',' ' ')
    set -f
    for token in $raw; do
        case "$token" in
            all) parsed_plugins=$plugin_ids ;;
            none) parsed_plugins= ;;
            *)
                if valid_plugin "$token"; then
                    case " $parsed_plugins " in
                        *" $token "*) ;;
                        *) parsed_plugins="${parsed_plugins:+$parsed_plugins }$token" ;;
                    esac
                else
                    echo "EasyWRT: Unknown plugin '$token'. Valid plugins: $plugin_ids" >&2
                fi ;;
        esac
    done
    set +f
}

has_tty() {
    [ -r /dev/tty ] && [ -w /dev/tty ] && ( : < /dev/tty ) 2>/dev/null
}

menu_select_plugins() {
    parsed_plugins=
    if command -v ubus >/dev/null 2>&1; then
        plugin_inventory=$(ubus call easywrt.addons inventory 2>/dev/null) || plugin_inventory=
    fi
    menu_map=
    n=0
    printf 'EasyWRT: Choose optional plugins to install (Enter for none):\n'
    for id in $plugin_ids; do
        plugin_is_installed "$id" && continue
        n=$((n + 1))
        menu_map="${menu_map:+$menu_map }$n:$id"
        printf '  %s) %s (%s)\n' "$n" "$(plugin_display_name "$id")" "$id"
    done
    if [ "$n" = 0 ]; then
        echo 'EasyWRT: All optional plugins are already installed.'
        return 0
    fi
    printf 'Numbers or ids (space separated), all, or none: '
    answer=
    IFS= read -r answer 2>/dev/null < /dev/tty || answer=
    [ -n "$answer" ] || return 0
    answer=$(printf '%s' "$answer" | tr ',' ' ')
    set -f
    for token in $answer; do
        case "$token" in
            all) parsed_plugins=$plugin_ids ;;
            none) parsed_plugins= ;;
            *[!0-9]*)
                if valid_plugin "$token"; then
                    case " $parsed_plugins " in
                        *" $token "*) ;;
                        *) parsed_plugins="${parsed_plugins:+$parsed_plugins }$token" ;;
                    esac
                else
                    echo "EasyWRT: Unknown plugin '$token'. Valid plugins: $plugin_ids" >&2
                fi ;;
            *)
                id=
                for entry in $menu_map; do
                    case "$entry" in "$token:"*) id=${entry#*:} ;; esac
                done
                if [ -n "$id" ]; then
                    case " $parsed_plugins " in
                        *" $id "*) ;;
                        *) parsed_plugins="${parsed_plugins:+$parsed_plugins }$id" ;;
                    esac
                else
                    echo "EasyWRT: Unknown plugin number: $token" >&2
                fi ;;
        esac
    done
    set +f
}

choose_plugins() {
    selected_plugins=
    plugin_inventory=
    parsed_plugins=
    raw=${EASYWRT_PLUGINS:-}
    if [ -n "$raw" ]; then
        parse_plugin_selection "$raw"
    elif [ "${EASYWRT_FULL:-0}" = 1 ]; then
        parse_plugin_selection all
    elif ! has_tty; then
        echo 'EasyWRT: No terminal for plugin selection; no optional plugins selected. Choose plugins later in Settings > Management > Guided setup or Settings > Add-ons.'
        return 0
    else
        menu_select_plugins
    fi
    # Install in catalog order so dependencies (Log Storage) go before their users (Cloud History).
    for id in $plugin_ids; do
        case " $parsed_plugins " in *" $id "*) ;; *) continue ;; esac
        plugin_is_installed "$id" && continue
        selected_plugins="${selected_plugins:+$selected_plugins }$id"
    done
}

wait_addons_rpc() {
    n=0
    while [ "$n" -lt 10 ]; do
        if ubus list easywrt.addons >/dev/null 2>&1; then
            return 0
        fi
        n=$((n + 1))
        sleep 1
    done
    return 1
}

report_job() {
    st=$1
    ids=$2
    reported=0
    for id in $ids; do
        okv=$(printf '%s' "$st" |
            jsonfilter -e "@.result.results[@.id='$id'].ok" 2>/dev/null) || okv=
        errv=$(printf '%s' "$st" |
            jsonfilter -e "@.result.results[@.id='$id'].error" 2>/dev/null) || errv=
        case "$okv" in
            true)
                echo "EasyWRT: Installed $(plugin_name "$id")."
                reported=1 ;;
            false)
                echo "EasyWRT: Could not install $(plugin_name "$id"): ${errv:-failed}"
                reported=1 ;;
        esac
    done
    if [ "$reported" = 0 ]; then
        okv=$(printf '%s' "$st" | jsonfilter -e '@.ok' 2>/dev/null) || okv=
        reason=$(printf '%s' "$st" | jsonfilter -e '@.reason' 2>/dev/null) || reason=
        if [ "$okv" = true ]; then
            echo 'EasyWRT: Plugin installation finished.'
        else
            echo "EasyWRT: Plugin installation failed: ${reason:-see Settings > Add-ons.}"
        fi
    fi
}

poll_job() {
    job_id=$1
    ids=$2
    attempt=0
    while [ "$attempt" -lt 300 ]; do
        st=$(ubus call easywrt.addons job_status "{\"id\":\"$job_id\"}" 2>/dev/null) || st=
        job_error=$(printf '%s' "$st" | jsonfilter -e '@.error' 2>/dev/null) || job_error=
        case "$job_error" in
            not_found|invalid_id)
                echo 'EasyWRT: Plugin installation status is unavailable. Check Settings > Add-ons.' >&2
                return 0 ;;
        esac
        done_val=$(printf '%s' "$st" | jsonfilter -e '@.done' 2>/dev/null) || done_val=
        if [ "$done_val" = true ]; then
            report_job "$st" "$ids"
            return 0
        fi
        attempt=$((attempt + 1))
        sleep 2
    done
    echo 'EasyWRT: Plugin installation timed out. Check Settings > Add-ons for progress.' >&2
}

# The add-on manager installs one plugin per job.
apply_plugin_ids() {
    for id in $1; do
        attempt=0
        resp=
        while [ "$attempt" -lt 5 ]; do
            resp=$(ubus call easywrt.addons apply "{\"ids\":[\"$id\"],\"operation\":\"install\",\"confirm\":true}" 2>/dev/null) || resp=
            [ -z "$resp" ] || break
            attempt=$((attempt + 1))
            [ "$attempt" -lt 5 ] || break
            sleep 2
        done
        job_id=$(printf '%s' "$resp" | jsonfilter -e '@.job.id' 2>/dev/null) || job_id=
        if [ -n "$job_id" ]; then
            poll_job "$job_id" "$id"
        else
            reason=$(printf '%s' "$resp" | jsonfilter -e '@.reason' 2>/dev/null) || reason=
            echo "EasyWRT: Could not install $(plugin_name "$id"): ${reason:-the add-on manager rejected the request.}" >&2
        fi
    done
}

install_plugins() {
    ids=$1
    [ -n "$ids" ] || return 0
    json_ids=
    for id in $ids; do
        json_ids="${json_ids:+$json_ids,}\"$id\""
    done
    attempt=0
    review=
    while [ "$attempt" -lt 5 ]; do
        review=$(ubus call easywrt.addons review \
            "{\"ids\":[$json_ids],\"operation\":\"install\"}" 2>/dev/null) || review=
        if [ -n "$review" ] && printf '%s' "$review" | jsonfilter -e '@.items' >/dev/null 2>&1; then
            break
        fi
        review=
        attempt=$((attempt + 1))
        [ "$attempt" -lt 5 ] || break
        sleep 2
    done
    if [ -z "$review" ]; then
        echo 'EasyWRT: Could not review plugins. Install them later from Settings > Add-ons.' >&2
        return 0
    fi
    blockers=$(printf '%s' "$review" | jsonfilter -e '@.blockers[*]' 2>/dev/null) || blockers=
    if [ -n "$blockers" ]; then
        printf '%s\n' "$blockers" | while IFS= read -r blocker; do
            [ -n "$blocker" ] && echo "EasyWRT: $blocker"
        done
    fi
    allowed=
    for id in $ids; do
        action=$(printf '%s' "$review" |
            jsonfilter -e "@.items[@.id='$id'].action" 2>/dev/null) || action=
        reason=$(printf '%s' "$review" |
            jsonfilter -e "@.items[@.id='$id'].reason" 2>/dev/null) || reason=
        if [ "$action" = install ]; then
            allowed="${allowed:+$allowed }$id"
        elif [ -n "$reason" ] && ! printf '%s\n' "$blockers" | grep -Fxq "$reason"; then
            echo "EasyWRT: Skipping $(plugin_name "$id"): $reason"
        fi
    done
    [ -n "$allowed" ] || return 0
    apply_plugin_ids "$allowed"
}

plugin_missing_packages() {
    id=$1
    if [ -n "${dependency_report:-}" ]; then
        has=$(printf '%s' "$dependency_report" |
            jsonfilter -e "@.modules['$id'].installed" 2>/dev/null) || has=
        case "$has" in
            true|false)
                printf '%s' "$dependency_report" |
                    jsonfilter -e "@.modules['$id'].missing[*]" 2>/dev/null
                return 0 ;;
        esac
    fi
    plugin_feed_packages "$id"
}

install_plugin_feed_packages() {
    dependency_report=
    if command -v ubus >/dev/null 2>&1; then
        dependency_report=$(ubus call easywrt dependencies 2>/dev/null) || dependency_report=
    fi
    pkgs=
    for id in $plugin_ids; do
        installed "$(plugin_package "$id")" || continue
        for pkg in $(plugin_missing_packages "$id"); do
            case " $pkgs " in
                *" $pkg "*) ;;
                *) pkgs="${pkgs:+$pkgs }$pkg" ;;
            esac
        done
    done
    [ -n "$pkgs" ] || return 0
    missing=$(missing_packages $pkgs)
    [ -n "$missing" ] || return 0
    if [ "$feeds_refreshed" != 1 ]; then
        # One bad feed fails the whole refresh; the other feeds may still work.
        "$pm" update || echo "EasyWRT: Some $pm feeds could not be refreshed. Trying the plugin packages anyway." >&2
        feeds_refreshed=1
    fi
    failed=
    if [ "$pm" = apk ]; then
        for pkg in $missing; do
            apk add "$pkg" || failed="${failed:+$failed }$pkg"
        done
    else
        opkg install $missing || failed=$missing
    fi
    [ -z "$failed" ] ||
        echo "EasyWRT: Some plugin packages could not be installed: $failed" >&2
    left=$(missing_packages $missing)
    if [ -n "$left" ]; then
        echo "EasyWRT: Missing plugin packages: $left" >&2
        echo 'EasyWRT: Install them from Settings > Management > Feature dependencies or the OpenWrt package manager, then rerun the installer.' >&2
    fi
}

extras() {
    choose_plugins
    if [ -n "$selected_plugins" ]; then
        /etc/init.d/rpcd reload >/dev/null 2>&1 || :
        if wait_addons_rpc; then
            install_plugins "$selected_plugins"
        else
            echo 'EasyWRT: Add-on manager did not become available; install chosen plugins later from Settings > Add-ons.' >&2
        fi
    fi
    install_plugin_feed_packages
    setup_history || :
    if [ -x /usr/libexec/easywrt-services ]; then
        /usr/libexec/easywrt-services start || :
    fi
    /etc/init.d/rpcd reload || :
    feature_summary
}

installed_at() {
    if [ "$pm" = apk ]; then
        installed "$1=$2"
    else
        installed "$1" && opkg status "$1" | grep -Fxq "Version: $2"
    fi
}

download() {
    if ! wget -T 40 -O "$dir/$1" "https://raw.githubusercontent.com/wpfyorg/EasyWRT/v$2/packages/$1"; then
        rm -f "$dir/$1"
        wget -T 40 -O "$dir/$1" "https://github.com/wpfyorg/EasyWRT/releases/download/v$2/$1" ||
            fail 'Both downloads failed. Check that DNS resolves github.com and that the router clock is correct (TLS fails when the clock is wrong), or use the manual installation instructions.'
    fi
    sum=$(sha256sum "$dir/$1")
    [ "${sum%% *}" = "$3" ] || fail 'Checksum mismatch. Installation stopped.'
}

install_catalog() {
    if [ "$pm" = apk ]; then
        set -- "$dir"/easywrt-pilot-catalog-*.apk
    else
        set -- "$dir"/easywrt-pilot-catalog_*_all.ipk
    fi
    if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
        fail 'Missing plugin catalog package in the installer archive.'
    fi
    if [ "$pm" = apk ]; then
        apk --no-network add --force-non-repository --allow-untrusted "$1" ||
            fail 'Could not install the plugin catalog.'
    else
        opkg install "$1" || fail 'Could not install the plugin catalog.'
    fi
}

preflight() {
    [ "$(id -u)" = 0 ] || fail 'Run as root over SSH.'
    [ -r /etc/openwrt_release ] || fail 'OpenWrt is required.'
    if command -v apk >/dev/null && apk info -e luci-base >/dev/null 2>&1; then
        pm=apk
    elif command -v opkg >/dev/null; then
        pm=opkg
    else
        fail 'Requires OpenWrt with APK or OPKG and luci-base.'
    fi
    for cmd in uci ucode ubus jsonfilter wget mktemp sha256sum; do
        command -v "$cmd" >/dev/null || fail "Missing $cmd. Requires modern LuCI."
    done
    fs=$(ubus call system board | jsonfilter -e '@.rootfs_type') || fail 'Cannot identify root filesystem.'
    case "$fs" in
        ''|initramfs|tmpfs|ramfs|rootfs) fail 'Persistent storage required. Do not install in recovery mode.' ;;
    esac
    if grep -q ' /overlay ' /proc/mounts; then
        grep -Eq ' /overlay (ext[234]|f2fs|jffs2|ubifs|btrfs|xfs|bcachefs) rw[, ]' /proc/mounts || fail 'No writable persistent overlay.'
    else
        grep -Eq ' / (ext[234]|f2fs|jffs2|ubifs|btrfs|xfs|bcachefs) rw[, ]' /proc/mounts || fail 'No writable persistent root filesystem.'
    fi
    for dep in luci-base luci-mod-status luci-app-package-manager rpcd-mod-ucode uhttpd-mod-ubus usign; do
        installed "$dep" || fail "Missing OpenWrt package: $dep"
    done
    for path in /www/luci-static/resources/luci.js /www/luci-static/resources/view/package-manager.js \
        /usr/libexec/package-manager-call /usr/share/ucode/luci/template/header.ut; do
        [ -s "$path" ] || fail "Incompatible LuCI installation: missing $path"
    done
    [ -z "$(uci changes luci)" ] || fail 'Apply or revert pending LuCI settings first.'
    for conflict in luci-app-cortex luci-theme-cortex cortex-common cortex-clientid cortex-speedtest cortex-latency cortex-chanai; do
        if installed "$conflict"; then fail "Existing $conflict installation; refusing to replace its files."; fi
    done
}

# Download and verify the release archive into $dir.
fetch_release() {
    if [ "$pm" = apk ]; then
        file=easywrt-$version-apk.tar.gz
        digest=16f2590dc93f5608fc2843119e4f41c273674bf950bd9a4eaab04681868e5fd4
        rollback=luci-theme-easywrt-1.1.0-r19.apk
        rollback_digest=51f5fd593049ec4c809e165504304ea38616fa220d449ab13aae772c32ac0f4f
    else
        file=easywrt-$version-ipk.tar.gz
        digest=d9af91419eae0ca5301f2c88f5956b760a2c1b2c8cccfe6fd6010386ccd7db49
        rollback=luci-theme-easywrt_1.1.0-r19_all.ipk
        rollback_digest=63f0a3d992ffffd144ff2de934b25cd4a3a31eca719328bcd6537f33c0e36a9d
    fi
    check_internet
    # The archive, its unpacked files and the stage need about 16 MB in /tmp.
    free=$(df -k /tmp 2>/dev/null | awk 'NR == 2 { print $4 }')
    [ -z "$free" ] || [ "$free" -ge 16384 ] ||
        fail "Not enough free space in /tmp (${free} KB free, 16 MB needed). Free some space or restart the router, then try again."
    dir=$(mktemp -d /tmp/easywrt.XXXXXX) || fail 'Cannot create temporary directory.'
    trap 'rm -rf "$dir"; release_lock' EXIT
    download "$file" "$version" "$digest"
    tar -xzf "$dir/$file" -C "$dir"
    (cd "$dir" && sha256sum -c SHA256SUMS) || fail 'Package checksum mismatch.'
    rm "$dir/$file"
}

install_easywrt() {
    tries=0
    while ! ln -s "$$" "$lock" 2>/dev/null; do
        tries=$((tries + 1))
        [ "$tries" -le 3 ] || fail 'Cannot create the installer lock.'
        owner=$(readlink "$lock" 2>/dev/null) || continue
        case "$owner" in ''|*[!0-9]*) fail 'Another EasyWRT installation is running. Wait for it to finish, then try again.' ;; esac
        kill -0 "$owner" 2>/dev/null && fail 'Another EasyWRT installation is running. Wait for it to finish, then try again.'
        # the owner is gone: remove its link, but only while it still names that owner
        command -v flock >/dev/null 2>&1 ||
            fail "An earlier installation stopped without cleaning up. Remove $lock, then try again."
        flock "$lock.guard" sh -c '[ "$(readlink "$1")" = "$2" ] && rm -f "$1"; :' sh "$lock" "$owner" ||
            fail 'Cannot create the installer lock.'
    done
    trap 'release_lock' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    preflight
    bundled=false
    mode=core
    if installed_at luci-theme-easywrt "$version"; then
        echo 'EasyWRT is already installed. Manage individual modules in Add-ons.'
        if ! installed_at easywrt-pilot-catalog "$version"; then
            echo 'EasyWRT: The plugin catalog is missing or outdated. Repairing it.'
            fetch_release
            install_catalog
            installed_at easywrt-pilot-catalog "$version" || fail 'Plugin catalog installation incomplete.'
        fi
        extras
        return 0
    fi
    if installed_at luci-theme-easywrt 1.1.0-r19 && ! installed easywrt-pilot-catalog; then
        bundled=true
        mode=full
    elif installed luci-theme-easywrt; then
        mode=full
        old=
        for release in 1.1.0-r23 1.1.0-r24 1.1.0-r25 1.1.0-r26 1.1.0-r27 1.1.0-r28; do
            if installed_at luci-theme-easywrt "$release"; then old=$release; fi
        done
        [ -n "$old" ] || fail 'Unsupported version. See the migration instructions.'
        if [ "$old" = 1.1.0-r28 ]; then
            # r28 fresh installs only have the core and catalog; add-ons are optional.
            installed_at easywrt-pilot-catalog "$old" || fail 'Restore the matching easywrt-pilot-catalog before upgrading.'
        else
            for pkg in easywrt-wifi easywrt-multiap easywrt-pilot-catalog \
                easywrt-addon-speedtest easywrt-addon-adguard easywrt-addon-usteer easywrt-addon-traffic \
                easywrt-addon-latency easywrt-addon-clientid easywrt-addon-chanai easywrt-addon-dns-activity \
                easywrt-addon-history easywrt-addon-cloud easywrt-addon-storage easywrt-addon-sqm; do
                installed_at "$pkg" "$old" || fail "Restore the matching $pkg before upgrading."
            done
            if [ "$old" = 1.1.0-r25 ] || [ "$old" = 1.1.0-r26 ] || [ "$old" = 1.1.0-r27 ] || installed easywrt-addon-analytics; then
                installed_at easywrt-addon-analytics "$old" || fail 'Restore the matching analytics module first.'
            fi
        fi
    fi
    fetch_release
    set --
    if [ "$bundled" = true ]; then
        mkdir "$dir/old"
        download "$rollback" 1.1.0-r19 "$rollback_digest"
        mv "$dir/$rollback" "$dir/old/"
        set -- --bundled "$dir/old/$rollback"
    fi
    ensure_bootstrap
    ensure_core_deps
    helper=$dir/stage-install.sh
    sh "$helper" stage --artifacts "$dir" --stage "$dir/stage" --mode "$mode" --pm "$pm" "$@"
    if [ "$bundled" = true ]; then
        trap 'release_lock' EXIT
        echo "Before reboot, roll back to r19 with: sh $helper rollback-bundled --stage $dir/stage --pm $pm --confirm"
    fi
    sh "$helper" apply --stage "$dir/stage" --pm "$pm" --confirm
    installed_at luci-theme-easywrt "$version" || fail 'Core installation incomplete.'
    if [ "$mode" = core ]; then
        install_catalog
    fi
    installed_at easywrt-pilot-catalog "$version" || fail 'Plugin catalog installation incomplete.'
    [ "$(uci -q get luci.main.mediaurlbase)" = /luci-static/easywrt ] || fail 'Theme not activated. See recovery instructions.'
    extras
    echo 'EasyWRT installed. Sign out and reload the router web interface.'
    echo 'Manage plugins in Settings > Add-ons or Settings > Management > Guided setup.'
}

install_easywrt
