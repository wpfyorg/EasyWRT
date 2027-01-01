// Modified by EasyWRT on 2026-12-20; based on luci-cortex by dtechterminal.
// cortex.common: helpers shared by the cortex-* packages, one copy each.
//
//   router_seed, spread   per-router schedule offsets (cortex-speedtest,
//                         cortex-update; update salts its seed with 'update-')
//   parse_time            HH:MM (one-digit hours allowed) -> [ h, m ]
//   CRONTAB_LOCK,         the one lock directory every writer of root's
//   crontab_merge,        crontab takes, and the locked rewrite
//   crontab_update
//   private_dir           root-owned 0700 directory under /tmp (never a symlink)
//   PUBLIC_RESOLVERS      well-known public DNS resolvers (IPv4)
//   PROBE_TARGETS         the default reachability probe targets
//
// Needs only the fs module, so it is unit-tested on the build host.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';

/* create or tighten a root-owned private directory: a directory planted
   in /tmp by another user (or a symlink) must never redirect our files */
export function private_dir(path) {
	let st = fs.lstat(path);

	if (!st) {
		fs.mkdir(path, 0o700);
		st = fs.lstat(path);
	}

	if (!st || st.type != 'directory' || st.uid != 0)
		return false;

	if ((st.mode & 0o077) != 0 && !fs.chmod(path, 0o700))
		return false;

	st = fs.lstat(path);
	return !!st && st.type == 'directory' && st.uid == 0 && (st.mode & 0o077) == 0;
};

/* true when a value contains a line break (line-based files and shell safety) */
export function has_linebreak(v) {
	return type(v) == 'string' && (index(v, '\n') >= 0 || index(v, '\r') >= 0);
};

/* the per-router seed: the first MAC that is set and not all zeros, or null */
export function router_seed(netdir) {
	for (let d in [ 'eth0', 'br-lan', 'lan1' ]) {
		const m = trim(fs.readfile(`${netdir ?? '/sys/class/net'}/${d}/address`) ?? '');

		if (m != '' && m != '00:00:00:00:00:00') return m;
	}

	return null;
};

/* stable 0..n-1 from a per-router seed (MAC), so routers spread out */
export function spread(seed, n) {
	let h = 5381;

	for (let i = 0; i < length(seed ?? ''); i++)
		h = ((h * 33) ^ ord(seed, i)) & 0x7fffffff;

	return h % n;
};

/* 'H:MM' or 'HH:MM', 00:00-23:59 -> [ h, m ], else null */
export function parse_time(t) {
	if (has_linebreak(t)) return null;
	const m = match(t ?? '', /^([01]?[0-9]|2[0-3]):([0-5][0-9])$/);

	return m ? [ +m[1], +m[2] ] : null;
};

/* every writer of root's crontab takes this lock directory */
export const CRONTAB_LOCK = '/var/lock/cortex-crontab.lock';
export const CRONTAB = '/etc/crontabs/root';

/* crontab text with the line tagged `tag` replaced (or removed when line is null) */
export function crontab_merge(text, line, tag) {
	const lines = split(text ?? '', '\n');
	if (lines[length(lines) - 1] == '') pop(lines);
	const keep = filter(lines, (l) => substr(trim(l), -length(tag)) != tag);

	if (line) push(keep, line);

	return length(keep) ? join('\n', keep) + '\n' : '';
};

/*
 * Put our line (tagged `tag`) into root's crontab, or take it out when
 * line is null. Every writer takes the same lock directory, reads the
 * file again inside it and hands the result to `crontab -` on stdin (no
 * staging file). A holder that died leaves a lock older than 30 s, which
 * is removed and taken over; after 5 s without the lock (50 tries 100 ms
 * apart, also when a stale lock cannot be removed) the update fails.
 * SIGPIPE is ignored while writing, so a crontab that exits
 * without reading makes the write fail (ok false) instead of killing this
 * process with the lock still held. path, install and lockdir are for
 * tests. Returns { changed, ok }.
 */
export function crontab_update(line, tag, path, install, lockdir) {
	path ??= CRONTAB;
	install ??= 'crontab -';
	lockdir ??= CRONTAB_LOCK;

	let locked = false;

	for (let i = 0; i < 50 && !(locked = fs.mkdir(lockdir, 0700)); i++) {
		/* a stale lock that was removed is retried at once */
		if (time() - (fs.stat(lockdir)?.mtime ?? time()) > 30 && fs.rmdir(lockdir))
			continue;

		sleep(100);
	}

	if (!locked) return { changed: false, ok: false };
	const current = fs.readfile(path);
	if (current == null && fs.stat(path)) {
		fs.rmdir(lockdir);
		return { changed: false, ok: false };
	}
	const old = current ?? '';
	const text = !line && index(old, tag) < 0 ? old : crontab_merge(old, line, tag);
	let ok = true;

	if (text != old) {
		fs.mkdir(replace(path, /\/[^\/]*$/, ''));

		const p = fs.popen(install, 'w');

		/* after popen, so the crontab command keeps the default action */
		const pipe = signal('PIPE');

		signal('PIPE', 'ignore');
		ok = p != null && p.write(text) != null;
		ok = (p?.close() == 0) && ok;
		signal('PIPE', pipe ?? 'default');
	}

	if (locked) fs.rmdir(lockdir);

	return { changed: text != old, ok: ok };
};

/*
 * Well-known public DNS resolvers (Google, Cloudflare, Quad9, OpenDNS).
 * cortex-report keeps these unredacted; the reachability probes default
 * to PROBE_TARGETS, which must stay a subset of this list.
 */
export const PUBLIC_RESOLVERS = [ '8.8.8.8', '8.8.4.4', '1.1.1.1', '1.0.0.1', '9.9.9.9', '149.112.112.112',
	'208.67.222.222', '208.67.220.220' ];
export const PROBE_TARGETS = [ '1.1.1.1', '8.8.8.8' ];
