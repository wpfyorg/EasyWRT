#!/bin/sh
# Pre-install evidence for the isolated pilot core package.
# Records a fresh-install marker only when the package manager is doing an
# install and no pre-existing EasyWRT state is present before extraction.
# EASYWRT_PILOT_ACTION/EASYWRT_PILOT_VERSION are embedded by the builder.
# EASYWRT_ROOT is only for host tests; on a router it is empty.

if [ -n "${IPKG_INSTROOT:-}" ]; then
    return 0 2>/dev/null || exit 0
fi

ROOT=${EASYWRT_ROOT:-}
action=${EASYWRT_PILOT_ACTION:-upgrade}
version=${EASYWRT_PILOT_VERSION:-}
marker="$ROOT/tmp/.easywrt-pilot-fresh"

rm -f "$marker" 2>/dev/null || :
[ "$action" = install ] || exit 0
[ -n "$version" ] || exit 0

# Any pre-existing EasyWRT configuration, trust or user state is ambiguous.
for path in \
    "$ROOT/etc/config/easywrt" \
    "$ROOT/etc/config/cortex-"* \
    "$ROOT/etc/easywrt" \
    "$ROOT/etc/easywrt-aps" \
    "$ROOT/etc/cortex"
do
    if [ -e "$path" ] || [ -L "$path" ]; then
        exit 0
    fi
done

mkdir -p "$ROOT/tmp" 2>/dev/null || exit 0
printf '%s\n' "$version" > "$marker" 2>/dev/null || rm -f "$marker" 2>/dev/null || :
