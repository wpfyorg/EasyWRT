#!/bin/sh
# Stage the opt-in factory marker and first-boot helper into an image files tree.
# Usage: packaging/pilot/image-stage.sh <files-dir>
set -eu
files=${1:?usage: image-stage.sh <files-dir>}
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$files/etc" "$files/usr/libexec"
cp "$here/image-factory" "$files/etc/easywrt-image-factory"
cp "$here/image-firstboot.sh" "$files/usr/libexec/easywrt-image-firstboot"
chmod 644 "$files/etc/easywrt-image-factory"
chmod 755 "$files/usr/libexec/easywrt-image-firstboot"
