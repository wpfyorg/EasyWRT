#!/bin/sh
# Opt-in factory-image first-boot marker handling. Shipped only in marked
# pilot images at /usr/libexec/easywrt-image-firstboot.
# EASYWRT_ROOT is only for host tests; on a router it is empty.

[ -z "${IPKG_INSTROOT:-}" ] || exit 0

ROOT=${EASYWRT_ROOT:-}
marker="$ROOT/etc/easywrt-image-factory"
done_state="$ROOT/etc/easywrt-image-firstboot.done"
config="$ROOT/etc/config/easywrt"

# No explicit factory marker means an ordinary, restored or upgraded image.
[ -f "$marker" ] || exit 0
[ "$(cat "$marker" 2>/dev/null)" = easywrt-image-factory-v1 ] || exit 0

# Already reconciled: never rewrite config or duplicate onboarding.
if [ -f "$done_state" ] && [ "$(cat "$done_state" 2>/dev/null)" = done ]; then
    exit 0
fi

mark_done() {
    [ -d "$done_state" ] && return 1
    tmp="$done_state.$$"
    rm -f "$tmp" 2>/dev/null || :
    if printf 'done\n' > "$tmp" 2>/dev/null && mv -f "$tmp" "$done_state" 2>/dev/null; then
        return 0
    fi
    rm -f "$tmp" 2>/dev/null || :
    return 1
}

has_onboarding() {
    [ -f "$config" ] || return 1
    awk '
        /^[[:space:]]*#/ { next }
        /^[[:space:]]*config[[:space:]]+onboarding([[:space:]]|$)/ { found=1 }
        /^[[:space:]]*config[[:space:]]+[^[:space:]]+[[:space:]]+('\''onboarding'\''|"onboarding"|onboarding)([[:space:]]|$)/ { found=1 }
        END { exit(found ? 0 : 1) }
    ' "$config"
}

is_factory_config() {
    [ -f "$config" ] || return 1
    awk '
        /^[[:space:]]*$/ { next }
        /^[[:space:]]*config[[:space:]]+update[[:space:]]+('\''update'\''|"update"|update)[[:space:]]*$/ { sections++; next }
        /^[[:space:]]*option[[:space:]]+auto[[:space:]]+('\''1'\''|"1"|1)[[:space:]]*$/ { options++; next }
        { bad=1 }
        END { exit((!bad && sections == 1 && options == 1) ? 0 : 1) }
    ' "$config"
}

# Existing onboarding state is always preserved.
if has_onboarding; then
    mark_done || :
    exit 0
fi

# Existing trust, user state or non-factory config is ambiguous/restored.
ambiguous=
for path in "$ROOT/etc/config/cortex-"* "$ROOT/etc/cortex" "$ROOT/etc/easywrt-aps"; do
    if [ -e "$path" ] || [ -L "$path" ]; then
        # An unchanged add-on default in the read-only image is not restored user state.
        name=${path##*/}
        case "$name" in
            cortex-chanai|cortex-latency|cortex-speedtest)
                if [ -f "$path" ] && [ ! -L "$path" ] &&
                    [ ! -e "$ROOT/overlay/upper/etc/config/$name" ] &&
                    [ ! -e "$ROOT/overlay/etc/config/$name" ] &&
                    cmp -s "$path" "$ROOT/rom/etc/config/$name"; then
                    continue
                fi
                ;;
        esac
        ambiguous=1
    fi
done
# The image ships /etc/easywrt/update.pub; any other entry is user state.
if [ -d "$ROOT/etc/easywrt" ]; then
    for entry in "$ROOT"/etc/easywrt/* "$ROOT"/etc/easywrt/.[!.]* "$ROOT"/etc/easywrt/..?*; do
        [ -e "$entry" ] || [ -L "$entry" ] || continue
        [ "${entry##*/}" = update.pub ] || ambiguous=1
    done
fi
if [ -n "$ambiguous" ]; then
    mark_done || :
    exit 0
fi
if [ -e "$config" ] || [ -L "$config" ]; then
    if [ -L "$config" ] || [ ! -f "$config" ] || ! is_factory_config ||
        [ -e "$ROOT/overlay/upper/etc/config/easywrt" ] ||
        [ -L "$ROOT/overlay/upper/etc/config/easywrt" ] ||
        [ -e "$ROOT/overlay/etc/config/easywrt" ] ||
        [ -L "$ROOT/overlay/etc/config/easywrt" ]; then
        mark_done || :
        exit 0
    fi
fi

[ -d "$ROOT/etc/config" ] || exit 0
tmp="$config.easywrt-image.$$"
rm -f "$tmp" 2>/dev/null || :
if [ -f "$config" ]; then
    if ! awk '
        { print }
        END {
            print ""
            print "config onboarding '\''onboarding'\''"
            print "\toption state '\''pending'\''"
        }
    ' "$config" > "$tmp" 2>/dev/null; then
        rm -f "$tmp" 2>/dev/null || :
        exit 0
    fi
else
    if ! printf "config onboarding 'onboarding'\n\toption state 'pending'\n" > "$tmp" 2>/dev/null; then
        rm -f "$tmp" 2>/dev/null || :
        exit 0
    fi
fi
if ! mv "$tmp" "$config" 2>/dev/null; then
    rm -f "$tmp" 2>/dev/null || :
    exit 0
fi
mark_done || :
