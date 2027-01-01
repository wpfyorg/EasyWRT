# Restore a saved /etc/config archive over the live directory.
# Returns 0 on success, 2 when the archive cannot be read, 1 when the
# directory swap failed (the old directory is put back).
restore_config_archive() {
	archive=$1
	target=$2
	work=$3
	rm -rf "$work"
	mkdir -p "$work" || return 1
	tar -tzf "$archive" >/dev/null 2>&1 || return 2
	tar -xzf "$archive" -C "$work" >/dev/null 2>&1 || return 2
	[ -d "$work/etc/config" ] || return 2

	old="${target}.old"
	rm -rf "$old"
	if [ -e "$target" ]; then
		mv "$target" "$old" || return 1
	fi
	if mv "$work/etc/config" "$target"; then
		rm -rf "$old"
		sync
		return 0
	fi
	rm -rf "$target"
	[ -e "$old" ] && mv "$old" "$target"
	return 1
}
