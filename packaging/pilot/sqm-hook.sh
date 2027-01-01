#!/bin/sh
# Lifecycle hook for the isolated easywrt-addon-sqm pilot package.
# Embedded into package scripts with EASYWRT_PILOT_ACTION set.
# Actions: install, upgrade, pre-upgrade, remove, post-remove.
# EASYWRT_ROOT is only for host tests; on a router it is empty.
# EASYWRT_PILOT_EMBED_LIB
if [ -z "${EASYWRT_PILOT_HOOK_LIB:-}" ]; then
    . "${EASYWRT_PILOT_LIB:-$(dirname "$0")/hook-lib.sh}"
fi
if [ -n "${IPKG_INSTROOT:-}" ]; then
    return 0 2>/dev/null || exit 0
fi

ROOT=${EASYWRT_ROOT:-}
action=${EASYWRT_PILOT_ACTION:-${1:-}}
INIT="$ROOT/etc/init.d/easywrt-cake-autorate"
CONF_DIR="$ROOT/etc/easywrt-cake-autorate"
AUTORATE_CONFIG="$ROOT/etc/config/easywrt-autorate"
JOB_DIR="$ROOT/tmp/easywrt-sqm-jobs"
RUN_DIR="$ROOT/var/run/easywrt-cake-autorate"
say() { echo "EasyWRT: $*" >&2; }

job_running() {
    [ -f "$JOB_DIR/job.json" ] || return 1
    command -v ucode >/dev/null 2>&1 || return 1
    EASYWRT_JOB="$JOB_DIR/job.json" ucode -e '
import * as fs from "fs";
let p = getenv("EASYWRT_JOB");
let raw = fs.readfile(p, 65537);
if (!raw || length(raw) > 65536) exit(1);
let j;
try { j = json(raw); } catch (e) { exit(1); }
if (type(j) != "object" || (j.state != "starting" && j.state != "running")) exit(1);
let pid = int(j.pid ?? 0, 10);
if (pid > 0) {
    let st = fs.readfile("/proc/" + pid + "/stat", 4096);
    if (st != null) {
        let m = match(st, /\) ([A-Z]) (.*)/);
        if (!m || m[1] == "Z" || m[1] == "X") exit(1);
        let start = j.starttime ?? null;
        if (start != null && start != 0) {
            let f = split(m[2], " ");
            if (int(f[18] ?? 0, 10) != int(start, 10)) exit(1);
        }
        exit(0);
    }
    exit(1);
}
exit((time() - (j.t0 ?? 0) < 10) ? 0 : 1);
' >/dev/null 2>&1
}

wait_jobs() {
    i=0
    while job_running; do
        if [ "$i" -ge 30 ]; then
            say 'A Smart Queue change is still running. Wait for it to finish and try again.'
            return 1
        fi
        sleep 1
        i=$((i + 1))
    done
    return 0
}

cleanup_runtime() {
    command -v ubus >/dev/null 2>&1 && ubus call service delete '{"name":"easywrt-sqm-job"}' >/dev/null 2>&1 || :
    rm -rf "$JOB_DIR"
    rm -rf "$RUN_DIR"
    rm -f "$ROOT/tmp/easywrt-sqm-boot-settled"
}

remove_generated() {
    for f in "$CONF_DIR"/config.ew_*.sh; do
        [ -f "$f" ] && rm -f "$f"
    done
}

keep_config() {
    [ -f "$AUTORATE_CONFIG" ] || return 0
    tmp="$AUTORATE_CONFIG.easywrt.$$"
    rm -f "$tmp" 2>/dev/null || :
    if awk '
        function unquote(s) {
            gsub(/^['\''"]+|['\''"]+$/, "", s)
            return s
        }
        function flush_config() {
            if (kind == "autorate") {
                if (!seen) print "\toption enabled '\''0'\''"
                if (!kept) print "\toption easywrt_kept '\''1'\''"
            }
        }
        BEGIN { kind = ""; seen = 0; kept = 0 }
        /^[[:space:]]*config[[:space:]]+/ {
            flush_config()
            kind = (tolower(unquote($2)) == "autorate") ? "autorate" : "other"
            seen = 0
            kept = 0
            print
            next
        }
        kind == "autorate" && /^[[:space:]]*option[[:space:]]+/ {
            name = unquote($2)
            if (name == "enabled") {
                if (!seen) print "\toption enabled '\''0'\''"
                seen = 1
                next
            }
            if (name == "easywrt_kept") {
                if (!kept) print "\toption easywrt_kept '\''1'\''"
                kept = 1
                next
            }
        }
        { print }
        END { flush_config() }
    ' "$AUTORATE_CONFIG" > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$AUTORATE_CONFIG"; then
        return 0
    fi
    rm -f "$tmp" 2>/dev/null || :
    rm -f "$AUTORATE_CONFIG" 2>/dev/null || :
    say 'Could not save Automatic speed settings for the next install.'
}

clean_ownership() {
    state="$ROOT/etc/easywrt/service-ownership.json"
    [ -f "$state" ] || return 0
    command -v ucode >/dev/null 2>&1 || return 0
    EASYWRT_STATE="$state" ucode -e '
import * as fs from "fs";
let p = getenv("EASYWRT_STATE");
let raw = fs.readfile(p, 65537);
if (!raw || length(raw) > 65536) exit(0);
let doc;
try { doc = json(raw); } catch (e) { exit(0); }
if (type(doc) != "object" || doc.schema != 1 || type(doc.services) != "object") exit(0);
delete doc.services.autorate;
let tmp = p + ".tmp";
if (!fs.writefile(tmp, sprintf("%J", doc))) exit(0);
fs.chmod(tmp, 0o600);
if (!fs.rename(tmp, p)) fs.unlink(tmp);
' >/dev/null 2>&1 || :
}

case "$action" in
    install) reload_luci ;;
    upgrade)
        wait_jobs || exit 1
        cleanup_runtime
        if [ -x "$INIT" ]; then
            "$INIT" enabled >/dev/null 2>&1 && "$INIT" restart >/dev/null 2>&1 || :
        fi
        say 'SQM add-on updated'
        reload_luci
        ;;
    pre-upgrade) : ;;
    remove|post-remove)
        wait_jobs || exit 1
        was_enabled=0
        had_generated=0
        if [ -x "$INIT" ] && "$INIT" enabled >/dev/null 2>&1; then
            was_enabled=1
        fi
        for f in "$CONF_DIR"/config.ew_*.sh; do
            [ -f "$f" ] && had_generated=1
        done
        if [ -x "$INIT" ]; then
            "$INIT" stop >/dev/null 2>&1 || :
            "$INIT" disable >/dev/null 2>&1 || :
        fi
        cleanup_runtime
        remove_generated
        rmdir "$CONF_DIR" 2>/dev/null || :
        keep_config
        rm -f "$ROOT/etc/easywrt/transactions/autorate.json"
        rm -f "$ROOT/etc/easywrt/transactions/sqm.json"
        rm -rf "$ROOT/etc/easywrt/backups/autorate" 2>/dev/null || :
        clean_ownership
        if [ "$had_generated" = 1 ] || [ "$was_enabled" = 1 ]; then
            if [ -x "$ROOT/etc/init.d/sqm" ]; then
                "$ROOT/etc/init.d/sqm" restart >/dev/null 2>&1 || :
            fi
        fi
        reload_luci
        ;;
    *) say "unknown action: $action"; exit 2 ;;
esac
