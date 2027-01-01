# Restore selected files from a saved /etc/config archive.
# Usage: restore_config_archive ARCHIVE TARGET WORK [CONFIG...]
# Returns 0 on success, 1 when a file operation failed, 2 when the archive
# cannot be read or has no requested config files. Unrelated config files
# in TARGET are left alone.
restore_config_archive() {
	archive=$1
	target=$2
	work=$3
	shift 3
	names="$*"
	rm -rf "$work"
	mkdir -p "$work" || return 1
	tar -tzf "$archive" >/dev/null 2>&1 || return 2
	tar -xzf "$archive" -C "$work" >/dev/null 2>&1 || return 1
	[ -d "$work/etc/config" ] || return 2

	list="$work/restore.list"
	: > "$list" || return 1
	for f in "$work/etc/config"/*; do
		[ -f "$f" ] || continue
		name=${f##*/}
		case "$name" in ''|*[!A-Za-z0-9_.-]*) continue ;; esac
		if [ -n "$names" ]; then
			keep=0
			for want in $names; do
				[ "$want" = "$name" ] && keep=1 && break
			done
			[ "$keep" = 1 ] || continue
		fi
		printf '%s\n' "$name" >> "$list"
	done
	[ -s "$list" ] || return 2

	mkdir -p "$work/old" || return 1
	while IFS= read -r name; do
		if [ -e "$target/$name" ]; then
			cp -p "$target/$name" "$work/old/$name" || {
				rm -rf "$work"
				return 1
			}
			: > "$work/old/$name.exists" || { rm -rf "$work"; return 1; }
		fi
		cp "$work/etc/config/$name" "$target/.$name.restore.tmp" || {
			rm -f "$target/."*".restore.tmp"
			rm -rf "$work"
			return 1
		}
	done < "$list"

	while IFS= read -r name; do
		if ! mv "$target/.$name.restore.tmp" "$target/$name"; then
			# Put every file back the way it was before this attempt.
			while IFS= read -r undo; do
				rm -f "$target/.$undo.restore.tmp"
				if [ -f "$work/old/$undo.exists" ]; then
					cp -p "$work/old/$undo" "$target/.$undo.restore.tmp" &&
						mv "$target/.$undo.restore.tmp" "$target/$undo"
				else
					rm -f "$target/$undo"
				fi
			done < "$list"
			sync
			rm -rf "$work"
			return 1
		fi
	done < "$list"

	sync || return 1
	rm -rf "$work"
	return 0
}

config_md5() {
	[ -f "$1" ] || return 0
	md5sum "$1" 2>/dev/null | awk '{ print $1 }'
}

configs_changed() {
	configs=$1
	baseline=$2
	[ -s "$baseline" ] || return 0
	for c in $configs; do
		cur=$(config_md5 "/etc/config/$c")
		want=$(awk -v f="/etc/config/$c" '$2 == f { print $1; exit }' "$baseline" 2>/dev/null)
		[ -n "$want" ] || continue
		[ "$cur" = "$want" ] || printf '%s\n' "$c"
	done
}

record_conflicts() {
	configs=$1
	baseline=$2
	out=$3
	[ -s "$baseline" ] || return 0
	for c in $(configs_changed "$configs" "$baseline"); do
		grep -qx "$c" "$out" 2>/dev/null || printf '%s\n' "$c" >> "$out"
	done
}

write_conflict_notice() {
	conflict=$1
	notice=$2
	[ -s "$conflict" ] || return 0
	names=$(tr '\n' ',' < "$conflict" | sed 's/,$//; s/,/, /g')
	printf 'While this change was waiting, another change was saved to %s. Putting the old settings back replaced that later change too.\n' "$names" > "$notice.tmp" || return 1
	mv "$notice.tmp" "$notice" || return 1
	sync
}
