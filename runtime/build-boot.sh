#!/bin/bash
# Build offline; never replace a working helper with an unsigned binary.
set -euo pipefail
cd "$(dirname "$0")/../.work/runtime"
if [[ ! -x boot || ../../runtime/boot.swift -nt boot ]]; then
    tmp=$(mktemp -d ./boot.XXXXXX)
    trap 'rm -rf "$tmp"' EXIT
    echo '<plist version="1.0"><dict><key>com.apple.security.virtualization</key><true/></dict></plist>' > "$tmp/entitlements.plist"
    swiftc ../../runtime/boot.swift -o "$tmp/boot"
    codesign -s - --entitlements "$tmp/entitlements.plist" -f "$tmp/boot"
    mv "$tmp/boot" boot
fi
