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
say() { echo "EasyWRT: $*" >&2; }

remove_generated() {
    for f in "$CONF_DIR"/config.ew_*.sh; do
        [ -f "$f" ] && rm -f "$f"
    done
}

clean_ownership() {
    state="$ROOT/etc/easywrt/service-ownership.json"
    [ -f "$state" ] || return 0
    command -v ucode >/dev/null 2>&1 || return 0
    EASYWRT_STATE="$state" ucode -e '
import * as fs from "fs";
let p = getenv("EASYWRT_STATE");
let dir = replace(p, /\/[^\/]+$/, "");
function update() {
	let raw = fs.readfile(p, 65537);
	if (!raw || length(raw) > 65536) return;
	let doc;
	try { doc = json(raw); } catch (e) { return; }
	if (type(doc) != "object" || doc.schema != 1 || type(doc.services) != "object") return;
	delete doc.services.autorate;
	let tmp = p + ".tmp";
	if (!fs.writefile(tmp, sprintf("%J", doc))) return;
	fs.chmod(tmp, 0o600);
	if (!fs.rename(tmp, p)) fs.unlink(tmp);
}
let lock = fs.open(dir, "r");
if (!lock || !lock.lock("x")) exit(0);
update();
lock.close();
' >/dev/null 2>&1 || :
}

case "$action" in
    install) reload_luci ;;
    upgrade)
        if [ -x "$INIT" ]; then
            "$INIT" enabled >/dev/null 2>&1 && "$INIT" restart >/dev/null 2>&1 || :
        fi
        say 'SQM add-on updated'
        reload_luci
        ;;
    pre-upgrade) : ;;
    remove|post-remove)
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
        remove_generated
        rmdir "$CONF_DIR" 2>/dev/null || :
        rm -f "$ROOT/etc/config/easywrt-autorate"
        rm -f "$ROOT/etc/easywrt/transactions/autorate.json"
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
