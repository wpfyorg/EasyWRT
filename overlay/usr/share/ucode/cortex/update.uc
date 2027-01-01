// cortex.update: EasyWRT package updater.
//
// Release metadata is a signed JSON document (update.json + update.json.sig)
// verified with OpenWrt usign before any package is downloaded. The job
// stages both the running release and the new release, then installs the new
// package, checks health and restores the staged running release on failure.
// Firmware updates are separate.
//
// Pure helpers (version, metadata, notes, view) are unit-tested on the build
// host. Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';

export const SCHEMA = 1;
export const MAX_META = 131072;
export const MAX_PKG = 20 * 1024 * 1024;
export const INTERVAL = 21600;
export const RETRY = 3600;
export const FIRST_DELAY = 600;
export const HEALTH_S = 30;
export const PKG_NAME = 'luci-theme-easywrt';
export const DEFAULT_BASE = 'https://raw.githubusercontent.com/wpfyorg/EasyWRT/main/packages/';
export const DEFAULT_PKG_BASE = 'https://raw.githubusercontent.com/wpfyorg/EasyWRT/';
export const DEFAULT_RELEASE_BASE = 'https://github.com/wpfyorg/EasyWRT/releases/download/';
export const DEFAULT_PUBKEY = '/etc/easywrt/update.pub';
export const DEFAULT_STATE = '/etc/easywrt/update.json';
export const DEFAULT_DIR = '/tmp/easywrt-update';
export const DEFAULT_CONFIG = '/etc/config/easywrt';
export const ADDON_LOCK = '/var/lock/easywrt-addons.lock';
export const PILOT_CATALOG = '/etc/easywrt/addons-catalog.json';

const VERSION_RE = /^([0-9]{1,5})\.([0-9]{1,5})\.([0-9]{1,5})-r([0-9]{1,5})$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const JOB_RE = /^[a-z0-9-]{1,64}$/;
const DEP_RE = /^[a-z0-9][a-z0-9._+-]{0,63}$/;
const SPLIT_MODULES = [
	{ id: 'wifi', pkg: 'easywrt-wifi', depends: [] },
	{ id: 'multiap', pkg: 'easywrt-multiap', depends: [ 'wifi' ] },
	{ id: 'speedtest', pkg: 'easywrt-addon-speedtest', depends: [] },
	{ id: 'adguard', pkg: 'easywrt-addon-adguard', depends: [] },
	{ id: 'usteer', pkg: 'easywrt-addon-usteer', depends: [ 'wifi' ] },
	{ id: 'catalog', pkg: 'easywrt-pilot-catalog', depends: [] },
	{ id: 'traffic', pkg: 'easywrt-addon-traffic', depends: [] },
	{ id: 'latency', pkg: 'easywrt-addon-latency', depends: [] },
	{ id: 'clientid', pkg: 'easywrt-addon-clientid', depends: [] },
	{ id: 'chanai', pkg: 'easywrt-addon-chanai', depends: [ 'wifi' ] },
	{ id: 'dns-activity', pkg: 'easywrt-addon-dns-activity', depends: [] },
	{ id: 'history', pkg: 'easywrt-addon-history', depends: [] },
	{ id: 'analytics', pkg: 'easywrt-addon-analytics', depends: [] },
	{ id: 'cloud', pkg: 'easywrt-addon-cloud', depends: [ 'storage' ] },
	{ id: 'storage', pkg: 'easywrt-addon-storage', depends: [] },
	{ id: 'sqm', pkg: 'easywrt-addon-sqm', depends: [] },
	{ id: 'parental', pkg: 'easywrt-addon-parental', depends: [] },
	{ id: 'vpn', pkg: 'easywrt-addon-vpn', depends: [] },
	{ id: 'multiwan', pkg: 'easywrt-addon-multiwan', depends: [] },
	{ id: 'notify', pkg: 'easywrt-addon-notify', depends: [] },
	{ id: 'admins', pkg: 'easywrt-addon-admins', depends: [] }
];
const HEALTH_FILES = [
	'/www/luci-static/easywrt/cascade.css',
	'/www/luci-static/resources/menu-easywrt.js',
	'/usr/share/rpcd/ucode/easywrt.uc',
	'/usr/share/rpcd/ucode/easywrt-update.uc',
	'/usr/share/ucode/cortex/update.uc'
];
const MAX_RELEASES = 6, MAX_ITEMS = 20, MAX_CHARS = 400;

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
}

function env(name, fallback) {
	let v = getenv(name);
	return (v != null && v !== '') ? v : fallback;
}

function slash(s) {
	return substr(s, -1) == '/' ? s : s + '/';
}

function dirname(path) {
	let d = replace(path, /\/[^\/]*$/, '');
	return d === '' ? '/' : d;
}

export function parse_version(v) {
	let m = match(trim(v ?? ''), VERSION_RE);
	if (!m) return null;
	return [ +m[1], +m[2], +m[3], +m[4] ];
};

export function cmp_version(a, b) {
	let x = parse_version(a), y = parse_version(b);
	if (!x || !y) return null;
	for (let i = 0; i < 4; i++) {
		if (x[i] != y[i]) return x[i] < y[i] ? -1 : 1;
	}
	return 0;
};

export function is_newer(a, b) {
	let c = cmp_version(a, b);
	return c != null && c > 0;
};

export function package_file(version, kind) {
	if (!parse_version(version)) return null;
	return kind == 'apk'
		? `luci-theme-easywrt-${version}.apk`
		: `luci-theme-easywrt_${version}_all.ipk`;
};

function valid_pkg(entry, version, kind) {
	if (type(entry) != 'object') return false;
	if (entry.file != package_file(version, kind)) return false;
	if (type(entry.sha256) != 'string' || !match(entry.sha256, SHA_RE)) return false;
	let size = +(entry.size ?? 0);
	return size > 0 && size <= MAX_PKG;
}

function module_def(id) {
	for (let def in SPLIT_MODULES)
		if (def.id == id) return def;
	return null;
}

function module_file(pkg, version, kind) {
	return kind == 'apk' ? `${pkg}-${version}.apk` : `${pkg}_${version}_all.ipk`;
}

function valid_module_fmt(raw, pkg, version, kind) {
	if (type(raw) != 'object') return null;
	if (type(raw.file) != 'string' || raw.file != module_file(pkg, version, kind)) return null;
	if (type(raw.sha256) != 'string' || !match(raw.sha256, SHA_RE)) return null;
	let size = raw.size;
	if ((type(size) != 'int' && type(size) != 'double') || !(size > 0 && size <= MAX_PKG) || size != int(size)) return null;
	if (type(raw.arch) != 'string' || raw.arch != 'all') return null;
	return { file: raw.file, sha256: raw.sha256, size: +size, arch: 'all' };
}

function valid_set(raw, version) {
	if (type(raw) != 'object') return null;
	let ids = keys(raw);
	if (!length(ids)) return null;
	let set = {};
	for (let id in ids) {
		let def = module_def(id);
		if (!def) return null;
		let e = raw[id];
		if (type(e) != 'object' || e.package != def.pkg || e.version != version) return null;
		if (type(e.depends) != 'array') return null;
		let depends = [];
		for (let dep in e.depends) {
			if (type(dep) != 'string' || !match(dep, DEP_RE)) return null;
			if (index(depends, dep) >= 0) return null;
			push(depends, dep);
		}
		let apk = null, ipk = null;
		if (e.apk != null) { apk = valid_module_fmt(e.apk, def.pkg, version, 'apk'); if (!apk) return null; }
		if (e.ipk != null) { ipk = valid_module_fmt(e.ipk, def.pkg, version, 'ipk'); if (!ipk) return null; }
		if (!apk && !ipk) return null;
		set[id] = { id: id, package: def.pkg, version: version, depends: depends, apk: apk, ipk: ipk };
	}
	for (let id in ids) {
		let def = module_def(id);
		let e = set[id];
		if (index(e.depends, PKG_NAME) < 0) return null;
		for (let dep_id in def.depends) {
			if (!set[dep_id]) return null;
			if (index(e.depends, module_def(dep_id).pkg) < 0) return null;
		}
		for (let dep in e.depends) {
			if (dep == PKG_NAME) continue;
			let found = false;
			for (let oid in ids) if (set[oid].package == dep) { found = true; break; }
			if (!found) return null;
		}
	}
	return set;
}

export function validate_metadata(doc) {
	if (type(doc) != 'object' || doc.schema != SCHEMA) return null;
	if (!parse_version(doc.latest)) return null;
	if (type(doc.releases) != 'object') return null;
	let releases = {};
	for (let ver in keys(doc.releases)) {
		if (!parse_version(ver)) return null;
		let r = doc.releases[ver];
		if (type(r) != 'object') return null;
		if (!valid_pkg(r.apk, ver, 'apk') || !valid_pkg(r.ipk, ver, 'ipk')) return null;
		releases[ver] = {
			apk: { file: r.apk.file, sha256: r.apk.sha256, size: +r.apk.size },
			ipk: { file: r.ipk.file, sha256: r.ipk.sha256, size: +r.ipk.size }
		};
	}
	if (!releases[doc.latest]) return null;
	let sets = null;
	if (doc.sets != null) {
		if (type(doc.sets) != 'object') return null;
		sets = {};
		for (let ver in keys(doc.sets)) {
			if (!releases[ver]) return null;
			let set = valid_set(doc.sets[ver], ver);
			if (!set) return null;
			sets[ver] = set;
		}
	}
	if (type(doc.changelog) != 'string' || length(doc.changelog) > MAX_META) return null;
	let out = { schema: SCHEMA, latest: doc.latest, releases, changelog: doc.changelog };
	if (sets) out.sets = sets;
	return out;
};

function clean(s) {
	s = replace(s, /\[([^\]]*)\]\([^\)]*\)/g, '$1');
	s = replace(s, /\s+/g, ' ');
	s = trim(s);
	if (length(s) > MAX_CHARS)
		s = substr(s, 0, MAX_CHARS - 3) + '...';
	return s;
}

// Parse release notes for versions in (current, latest], or just latest when
// current == latest. Returns { notes, more }.
export function parse_notes(text, current, latest, include_current) {
	text = substr(text ?? '', 0, MAX_META);
	let out = [], more = 0, r = null, sec = null, buf = null, kind = null, rn = 0;

	function flush() {
		if (buf == null) return;
		let s = clean(join(' ', buf));
		buf = null;
		if (s === '' || !r || !sec || sec.skip) return;
		if (kind == 'li') {
			rn++;
			if (rn > MAX_ITEMS) { r.more = (r.more ?? 0) + 1; return; }
			push(sec.items, s);
		}
		else if (!sec.h && !r.intro) r.intro = s;
		else if (sec.h && !sec.p && !length(sec.items)) sec.p = s;
	}

	function close() {
		flush();
		if (!r) return;
		let keep = [];
		for (let x in r.sections)
			if (length(x.items) || x.p) push(keep, { h: x.h, p: x.p, items: x.items });
		r.sections = keep;
		if (length(out) < MAX_RELEASES) push(out, r);
		else more++;
		r = null;
		sec = null;
	}

	for (let raw in split(text + '\n', '\n')) {
		let line = replace(raw, /\r$/, '');
		let m = match(line, /^##\s+\[?v?([0-9]+\.[0-9]+\.[0-9]+-r[0-9]+)/);
		if (m) {
			close();
			let v = m[1];
			let rest = replace(line, /^##\s+\[?v?[0-9]+\.[0-9]+\.[0-9]+-r[0-9]+\]?/, '');
			rest = replace(rest, /^\([^)]*\)/, '');
			rest = trim(replace(rest, /^\s*—\s*/, ''));
			let keep = parse_version(v) != null && (!latest || !is_newer(v, latest)) &&
				((current && is_newer(v, current)) || (include_current && current == v));
			if (keep) {
				sec = { items: [] };
				r = { version: v, title: rest !== '' ? clean(rest) : null, sections: [ sec ] };
				rn = 0;
			}
			continue;
		}
		if (match(line, /^##?\s/)) { close(); continue; }
		if (!r) continue;
		let h = match(line, /^###\s+(.*)$/);
		let li = match(line, /^\s?[-*]\s+(.*)$/);
		if (h) {
			flush();
			sec = { h: clean(h[1]), items: [], skip: lc(h[1]) == 'development', capped: rn >= MAX_ITEMS };
			push(r.sections, sec);
		}
		else if (li) {
			flush();
			buf = [ li[1] ];
			kind = 'li';
		}
		else if (match(line, /^\s*$/)) {
			flush();
		}
		else if (buf != null && ((kind == 'li' && match(line, /^\s\s/)) || kind == 'p')) {
			push(buf, line);
		}
		else {
			flush();
			buf = [ line ];
			kind = 'p';
		}
	}
	close();
	return { notes: out, more };
};

// ---- configuration and state ----

export function config() {
	let file = env('EASYWRT_UPDATE_CONFIG', DEFAULT_CONFIG);
	let u = {};
	let text = '';
	try { text = fs.readfile(file) ?? ''; } catch (e) { text = ''; }
	let inUpdate = false;
	for (let raw in split(text, '\n')) {
		let t = trim(raw);
		let m = match(t, /^config\s+(\S+)/);
		if (m) { inUpdate = m[1] == 'update'; continue; }
		if (!inUpdate) continue;
		let o = match(t, /^option\s+([A-Za-z0-9_]+)\s+(.*)$/);
		if (o) {
			let val = trim(o[2]);
			val = replace(val, /^['"]/, '');
			val = replace(val, /['"]$/, '');
			u[o[1]] = val;
		}
	}
	let autoRaw = env('EASYWRT_UPDATE_AUTO', u.auto ?? '1');
	let root = env('EASYWRT_UPDATE_ROOT', u.root || '');
	return {
		auto: autoRaw !== '0' && autoRaw !== 'false',
		base: slash(env('EASYWRT_UPDATE_BASE', u.base || DEFAULT_BASE)),
		pkg_base: slash(env('EASYWRT_UPDATE_PKG_BASE', u.pkg_base || DEFAULT_PKG_BASE)),
		release_base: slash(env('EASYWRT_UPDATE_RELEASE_BASE', u.release_base || DEFAULT_RELEASE_BASE)),
		pubkey: env('EASYWRT_UPDATE_PUBKEY', u.pubkey || DEFAULT_PUBKEY),
		state: env('EASYWRT_UPDATE_STATE', u.state || DEFAULT_STATE),
		dir: env('EASYWRT_UPDATE_DIR', u.dir || DEFAULT_DIR),
		root: root,
		recovery: env('EASYWRT_UPDATE_RECOVERY', u.recovery || ((root ? root : '') + '/etc/easywrt/update-recovery')),
		health_s: +(env('EASYWRT_UPDATE_HEALTH_S', u.health_s || HEALTH_S)) || HEALTH_S,
		lock: env('EASYWRT_UPDATE_LOCK', ADDON_LOCK),
		opkg_lock: env('EASYWRT_UPDATE_OPKG_LOCK', '/var/lock/opkg.lock'),
		apk_lock: env('EASYWRT_UPDATE_APK_LOCK', '/lib/apk/db/lock'),
		pilot_lock: !!fs.stat(env('EASYWRT_UPDATE_CATALOG', PILOT_CATALOG))
	};
};

export function read_state(cfg) {
	try {
		let s = json(fs.readfile(cfg.state) ?? '');
		return type(s) == 'object' ? s : {};
	} catch (e) { return {}; }
};

function write_atomic(path, text, mode) {
	let tmp = path + '.new';
	fs.unlink(tmp);
	let f = fs.open(tmp, 'wx', mode ?? 0o600);
	if (!f) return false;
	let ok = f.write(text) == length(text);
	f.close();
	if (!ok || !fs.chmod(tmp, mode ?? 0o600) || !fs.rename(tmp, path)) {
		fs.unlink(tmp);
		return false;
	}
	return true;
}

function ensure_dir(path) {
	let st = fs.lstat(path);
	if (st) {
		if (st.type != 'directory') return false;
		if ((st.mode & 0o777) != 0o700) fs.chmod(path, 0o700);
		return true;
	}
	return !!fs.mkdir(path, 0o700);
}

export function write_state(cfg, state) {
	let dir = dirname(cfg.state);
	if (!ensure_dir(dir)) return false;
	return write_atomic(cfg.state, sprintf('%J\n', state), 0o600);
};

export function key_configured(cfg) {
	let st = fs.stat(cfg.pubkey);
	return !!st && st.size > 0 && st.size < 8192;
};

// ---- runtime helpers ----

function sh(cmd) {
	let p = fs.popen(cmd, 'r');
	let out = p ? p.read('all') : '';
	let rc = p ? p.close() : 1;
	return { out: out ?? '', rc: rc ?? 1 };
}

function pid() {
	return split(fs.readfile('/proc/self/stat') ?? '0', ' ')[0];
}

function parse_status_map(out) {
	let map = {};
	let pkg = null, ver = null;
	for (let line in split(out ?? '', '\n')) {
		let m = match(line, /^Package:\s*(\S+)\s*$/);
		if (m) { pkg = m[1]; ver = null; continue; }
		if (pkg && match(line, /^\s*$/)) {
			if (ver) map[pkg] = ver;
			pkg = null; ver = null;
			continue;
		}
		if (pkg) {
			let v = match(line, /^Version:\s*(\S+)/);
			if (v) ver = trim(v[1]);
		}
	}
	if (pkg && ver) map[pkg] = ver;
	return map;
}

function installed_map(cfg) {
	let r = sh(`${env('EASYWRT_UPDATE_PMC', '/usr/libexec/package-manager-call')} list-installed 2>/dev/null`);
	let txt = trim(r.out ?? '');
	if (r.rc == 0) {
		if (substr(txt, 0, 1) == '[') {
			try {
				let list = json(txt);
				if (type(list) == 'array') {
					let map = {};
					for (let x in list)
						if (type(x) == 'object' && x.name && x.version) map[x.name] = trim(x.version);
					if (!length(list) || length(keys(map))) return map;
				}
			} catch (e) {}
		}
		else if (txt !== '') {
			let map = parse_status_map(r.out);
			if (length(keys(map))) return map;
		}
	}
	if (fs.access('/usr/bin/apk')) {
		let r = sh('apk info -v 2>/dev/null');
		if (r.rc == 0) {
			let map = {};
			for (let line in split(r.out ?? '', '\n')) {
				let m = match(trim(line), /^(.+?)-([0-9][^\s]*)$/);
				if (m) map[m[1]] = m[2];
			}
			if (length(keys(map))) return map;
		}
	}
	if (fs.access('/bin/opkg') || fs.access('/usr/bin/opkg')) {
		let r = sh('opkg list-installed 2>/dev/null');
		if (r.rc == 0) {
			let map = {};
			for (let line in split(r.out ?? '', '\n')) {
				let m = match(trim(line), /^(\S+)\s+-\s+(\S+)$/);
				if (m) map[m[1]] = m[2];
			}
			if (length(keys(map))) return map;
		}
	}
	return null;
}

function pmc_installed(cfg) {
	return installed_map(cfg) || {};
}

export function installed_version(cfg, inventory) {
	let map = inventory ?? pmc_installed(cfg);
	if (map[PKG_NAME]) return map[PKG_NAME];
	if (fs.access('/usr/bin/apk')) {
		let q = sh(`apk info -e ${PKG_NAME} >/dev/null 2>&1`);
		if (q.rc == 0) {
			let o = sh(`apk info -v ${PKG_NAME} 2>/dev/null`);
			let m = match(o.out, /luci-theme-easywrt-([0-9]+\.[0-9]+\.[0-9]+-r[0-9]+)/);
			if (m) return m[1];
		}
	}
	if (fs.access('/bin/opkg') || fs.access('/usr/bin/opkg')) {
		let o = sh(`opkg status ${PKG_NAME} 2>/dev/null`);
		let pkg = false;
		for (let line in split(o.out, '\n')) {
			if (match(line, /^Package:\s*luci-theme-easywrt\s*$/)) pkg = true;
			else if (pkg && match(line, /^\s*$/)) break;
			else if (pkg) {
				let v = match(line, /^Version:\s*(\S+)/);
				if (v) return trim(v[1]);
			}
		}
	}
	return null;
};

function split_from_map(map) {
	let out = [];
	if (!map) return out;
	for (let def in SPLIT_MODULES) {
		let v = map[def.pkg];
		if (v) push(out, { id: def.id, package: def.pkg, version: trim(v) });
	}
	return out;
}

export function installed_split(cfg) {
	return split_from_map(installed_map(cfg));
};

export function package_kind(cfg) {
	let apk = cfg?.apk || '/usr/bin/apk';
	let opkg = cfg?.opkg || '/bin/opkg';
	let opkg2 = cfg?.opkg2 || '/usr/bin/opkg';
	if (fs.access(apk)) {
		let q = sh(shq(apk) + ' info -e luci-base >/dev/null 2>&1');
		if (q.rc == 0) return 'apk';
	}
	if (fs.access(opkg) || fs.access(opkg2)) return 'ipk';
	return fs.access(apk) ? 'apk' : null;
};

function health_path(cfg, rel) {
	return (cfg.root || '') + rel;
}

function healthy(cfg, want) {
	let secs = +(cfg.health_s || HEALTH_S);
	let deadline = time() + secs;
	let last = 'timeout';
	while (time() <= deadline) {
		let ok = true;
		let cur = installed_version(cfg);
		if (cur != want) { last = 'version'; ok = false; }
		if (ok) {
			for (let rel in HEALTH_FILES) {
				let st = fs.stat(health_path(cfg, rel));
				if (!st || st.size <= 0) { last = 'files'; ok = false; break; }
			}
		}
		if (ok) {
			let m = sh('uci -q get luci.main.mediaurlbase 2>/dev/null');
			if (trim(m.out) != '/luci-static/easywrt') { last = 'theme'; ok = false; }
		}
		if (ok) {
			let u = sh('ubus -t 5 call easywrt dependencies >/dev/null 2>&1');
			if (u.rc != 0) { last = 'rpcd'; ok = false; }
		}
		if (ok) return { ok: true };
		if (time() < deadline) sleep(2000);
	}
	return { ok: false, why: last };
}

// ---- jobs ----

export function job_path(cfg) {
	return type(cfg?.job_file) == 'string' && length(cfg.job_file) ? cfg.job_file : cfg.dir + '/job.json';
};

export function read_job(cfg) {
	try {
		let j = json(fs.readfile(job_path(cfg)) ?? '');
		return type(j) == 'object' ? j : null;
	} catch (e) { return null; }
};

function write_job_raw(cfg, job) {
	return write_atomic(job_path(cfg), sprintf('%J\n', job), 0o600);
}

function write_job_locked(cfg, job, owned) {
	if (!ensure_dir(cfg.dir)) return false;
	let guard = fs.open(job_path(cfg) + '.guard', 'a');
	if (!guard) return false;
	if (!guard.lock('x')) { guard.close(); return false; }
	let ok = false;
	try {
		let cur = read_job(cfg);
		if (!owned || (cur && cur.id == job.id)) ok = write_job_raw(cfg, job);
	} catch (e) { ok = false; }
	guard.close();
	return ok;
}

export function write_job(cfg, job) {
	return write_job_locked(cfg, job, false);
};

function write_job_owned(cfg, job) {
	return write_job_locked(cfg, job, true);
};

function job_is_current(cfg, id) {
	let j = read_job(cfg);
	return !!(j && j.id == id);
}

function proc_root(cfg) {
	return type(cfg?.proc_dir) == 'string' && length(cfg.proc_dir) ? cfg.proc_dir : '/proc';
}

function pid_alive(p, cfg) {
	return p > 0 && !!fs.stat(proc_root(cfg) + '/' + p + '/stat');
}

// ---- shared package-operation lock (pilot only) ----
// The signed add-on manager and the updater both use the same /var/lock
// directory while the pilot catalog is installed. Public updates without the
// pilot catalog keep the original behavior.
//
// Every lock transition (acquire, release, stale recovery) is serialized by a
// short kernel flock guard so a recovery cannot race a live release/acquire.
// The directory and owner token remain the cross-process handoff record.

export const LOCK_GRACE = 10;

function lock_owner_at(path) {
	try { return trim(fs.readfile(path + '/owner') ?? ''); } catch (e) { return ''; }
}

function lock_owner(cfg) {
	return lock_owner_at(cfg.lock);
}

function lock_pid_alive(pid, cfg) {
	// Without /proc we cannot verify a process, so never treat its lock as stale.
	let proc = proc_root(cfg);
	if (!fs.stat(proc)) return true;
	return pid > 0 && !!fs.stat(proc + '/' + pid + '/stat');
}

export function lock_is_stale(cfg) {
	let st = fs.stat(cfg.lock);
	if (!st) return false;
	let now = time();
	let owner = lock_owner(cfg);
	if (owner === '') {
		// Crash between mkdir and writing the owner, or between unlink and rmdir.
		return st.mtime != null && now - st.mtime > LOCK_GRACE;
	}
	let m = match(owner, /^addon:([0-9]+):/);
	if (m) return !lock_pid_alive(int(m[1], 10), cfg);
	m = match(owner, /^job:([a-z0-9-]{1,64})$/);
	if (m) {
		let job = read_job(cfg);
		if (!job || job.id != m[1]) {
			// Token written before job.json exists, or a previous job file.
			let ost = fs.stat(cfg.lock + '/owner');
			let t = (ost && ost.mtime != null) ? ost.mtime : st.mtime;
			return t != null && now - t > LOCK_GRACE;
		}
		if (job.done === true) return true;
		if (job.pid) return !pid_alive(+job.pid, cfg);
		// Detached job launch/handoff grace before it records its PID.
		let t = job.t0;
		if (t == null) {
			let jst = fs.stat(job_path(cfg));
			t = (jst && jst.mtime != null) ? jst.mtime : 0;
		}
		return now - t > LOCK_GRACE;
	}
	return false;
};

function lock_acquire_raw(cfg, token) {
	if (!fs.mkdir(cfg.lock, 0o700)) return false;
	let n = fs.writefile(cfg.lock + '/owner', token);
	if (n == null || n != length(token)) {
		fs.unlink(cfg.lock + '/owner');
		fs.rmdir(cfg.lock);
		return false;
	}
	return true;
}

function lock_with_guard(cfg, fn) {
	let f = fs.open(cfg.lock + '.guard', 'a');
	if (!f) return false;
	if (!f.lock('x')) { f.close(); return false; }
	let r = false;
	try { r = fn(); } catch (e) { r = false; }
	f.close();
	return r;
}

function lock_acquire(cfg, token) {
	return lock_with_guard(cfg, () => lock_acquire_raw(cfg, token));
}

export function lock_release(cfg, token) {
	// The guard is only held briefly; retry so a contended release cannot
	// strand a lock owned by this live process.
	for (let attempt = 0; attempt < 100; attempt++) {
		if (lock_owner(cfg) != token) return false;
		if (lock_with_guard(cfg, () => {
			if (lock_owner(cfg) != token) return false;
			fs.unlink(cfg.lock + '/owner');
			return !!fs.rmdir(cfg.lock);
		})) return true;
		if (lock_owner(cfg) != token) return false;
		sleep(10);
	}
	return false;
};

function lock_remove_stale_raw(cfg) {
	if (!lock_is_stale(cfg)) return false;
	let owner = lock_owner(cfg);
	let aside = cfg.lock + '.stale.' + pid() + '.' + time();
	if (!fs.rename(cfg.lock, aside)) return false;
	let moved = lock_owner_at(aside);
	if (moved != owner) {
		if (!fs.stat(cfg.lock)) fs.rename(aside, cfg.lock);
		return false;
	}
	if (moved !== '') fs.unlink(aside + '/owner');
	fs.rmdir(aside);
	return true;
}

export function lock_remove_stale(cfg) {
	return lock_remove_stale_raw(cfg);
};

export function lock_acquire_or_recover(cfg, token) {
	return lock_with_guard(cfg, () => {
		if (lock_acquire_raw(cfg, token)) return true;
		if (lock_remove_stale_raw(cfg) && lock_acquire_raw(cfg, token)) return true;
		return false;
	});
};

export function job_view(cfg, job) {
	if (type(job) != 'object') return null;
	let v = {
		id: job.id, done: job.done === true, ok: job.ok === true ? true : (job.ok === false ? false : null),
		from: job.from, to: job.to, t0: job.t0, t1: job.t1, error: job.error, reason: job.reason,
		recovery: job.recovery === true, cleanup: job.cleanup === true,
		rolled_back: job.rolled_back === true ? true : (job.rolled_back === false ? false : null),
		unchanged: job.unchanged === true ? true : null, steps: []
	};
	if (!v.done && job.pid && !pid_alive(+job.pid)) {
		v.done = true;
		v.ok = false;
		v.error = 'stopped';
		v.reason = 'The update process stopped before it finished.';
	}
	if (!v.done && !job.pid && time() - (job.t0 ?? 0) > 10) {
		v.done = true;
		v.ok = false;
		v.error = 'stopped';
		v.reason = 'The update process did not start.';
	}
	for (let s in (type(job.steps) == 'array' ? job.steps : []))
		push(v.steps, { id: s.id, text: s.text, status: s.status, detail: s.detail });
	return v;
};

function recovery_root(cfg) { return cfg.recovery || ((cfg.root || '') + '/etc/easywrt/update-recovery'); }

function split_journal_path(cfg) { return recovery_root(cfg) + '/split.json'; }

function journal_present(cfg) { return !!fs.lstat(split_journal_path(cfg)); }

function stat_key(st) {
	return st ? st.inode + ':' + st.size + ':' + st.mtime + ':' + st.ctime : '-';
}

// The navigation badge needs one package version, not the install eligibility checks.
let badge_cache = null;
export function badge(cfg) {
	let latest = read_state(cfg).latest;
	if (!parse_version(latest)) return { newer: false };
	let db1 = fs.stat(replace(cfg.apk_lock, /\/lock$/, '/installed'));
	let db2 = fs.stat('/usr/lib/opkg/status');
	let key = latest + '|' + stat_key(db1) + '|' + stat_key(db2);
	let now = time();
	let settled = (!db1 || db1.mtime < now) && (!db2 || db2.mtime < now);
	if (badge_cache && badge_cache.key == key && settled) return badge_cache.val;
	let current;
	if (fs.access('/usr/bin/apk')) {
		let r = sh(`apk list --installed ${PKG_NAME} 2>/dev/null`);
		let m = match(r.out || '', /^luci-theme-easywrt-(\S+)\s/);
		if (r.rc == 0 && m) current = m[1];
	}
	current ??= installed_version(cfg, fs.access('/bin/opkg') || fs.access('/usr/bin/opkg') ? {} : null);
	let val = { latest, newer: !!(current && is_newer(latest, current)) };
	if (current != null) badge_cache = { key, val };
	return val;
};

export function view(cfg, ownToken) {
	let inventory = installed_map(cfg);
	let current = installed_version(cfg, inventory || {});
	let state = read_state(cfg);
	let job = job_view(cfg, read_job(cfg));
	let latest = parse_version(state.latest) ? state.latest : null;
	let newer = !!(current && latest && is_newer(latest, current));
	let notes = [], more = 0;
	if (latest && type(state.changelog) == 'string' && parse_version(current)) {
		let p = parse_notes(state.changelog, current, latest, current == latest);
		notes = p.notes;
		more = p.more;
	}
	let status = state.status == 'ok' ? 'ok' : state.status == 'error' ? 'error' : 'never';
	let keyOk = key_configured(cfg);
	let split = split_from_map(inventory);
	let journal = journal_present(cfg);
	let owner = lock_owner(cfg);
	let jobOwner = job && job.id ? 'job:' + job.id : '';
	let lockBusy = !!fs.stat(cfg.lock) && owner != ownToken &&
		owner != jobOwner && !lock_is_stale(cfg);
	let why = null;
	if (!parse_version(current)) why = 'current';
	else if (!keyOk) why = 'no_key';
	else if (job && !job.done) why = 'running';
	else if (lockBusy) why = 'running';
	else if (journal) {
		let cleanup = job && job.done && !job.ok &&
			(job.error == 'cleanup_failed' || job.error == 'recovery_cleanup');
		why = cleanup ? 'cleanup_pending' : 'interrupted';
	}
	else if (!inventory) why = 'inventory';
	else if (length(split) && current) {
		let mismatch = false;
		for (let m in split) if (m.version != current) mismatch = true;
		if (mismatch) why = 'split_mismatch';
		else if (newer && (type(state.sets) != 'array' || index(state.sets, current) < 0 || index(state.sets, latest) < 0))
			why = 'split_update';
		else if (newer && type(state.set_modules) == 'object' && state.set_modules) {
			let fromKeys = state.set_modules[current];
			let toKeys = state.set_modules[latest];
			let missing = false;
			for (let m in split) {
				if (type(fromKeys) != 'array' || index(fromKeys, m.id) < 0 ||
				    type(toKeys) != 'array' || index(toKeys, m.id) < 0) { missing = true; break; }
			}
			if (missing) why = 'split_preflight';
		}
		else if (!newer) why = 'no_update';
		else if (type(state.available) == 'array' && index(state.available, current) < 0) why = 'no_current';
	}
	else if (!newer) why = 'no_update';
	else if (type(state.available) == 'array' && index(state.available, current) < 0) why = 'no_current';
	return {
		schema: SCHEMA, current: parse_version(current) ? current : null,
		latest, newer, status, error: state.error ?? null,
		checked: state.checked ?? null, tried: state.tried ?? null,
		auto: cfg.auto, key_configured: keyOk,
		notes, more, job, can_install: why == null, why
	};
};

function fail_check(cfg, old, now, error) {
	let state = {
		schema: SCHEMA, status: 'error', error, tried: now, checked: old.checked,
		latest: old.latest, changelog: old.changelog, available: old.available,
		sets: old.sets, set_modules: old.set_modules
	};
	write_state(cfg, state);
	return view(cfg);
}

export function run_check(cfg) {
	let now = time();
	let old = read_state(cfg);
	if (!key_configured(cfg)) return fail_check(cfg, old, now, 'no_key');
	if (!ensure_dir(cfg.dir)) return fail_check(cfg, old, now, 'storage');
	let tag = pid() + '-' + now;
	let meta = cfg.dir + '/meta-' + tag + '.json';
	let sig = cfg.dir + '/meta-' + tag + '.sig';
	let base = cfg.base;
	let cleanup = () => { fs.unlink(meta); fs.unlink(sig); };
	let get = (url, out, max) => {
		fs.unlink(out);
		let r = sh(`wget -q -T 15 -O ${shq(out)} ${shq(url)} >/dev/null 2>&1`);
		let st = fs.stat(out);
		if (r.rc != 0 || !st || st.size <= 0) return 'unreachable';
		if (st.size > max) return 'too_large';
		return null;
	};
	let err = get(base + 'update.json', meta, MAX_META) || get(base + 'update.json.sig', sig, 8192);
	if (err) { cleanup(); return fail_check(cfg, old, now, err); }
	let v = sh(`usign -V -m ${shq(meta)} -p ${shq(cfg.pubkey)} -x ${shq(sig)} >/dev/null 2>&1`);
	if (v.rc != 0) { cleanup(); return fail_check(cfg, old, now, 'signature'); }
	let raw;
	try { raw = json(fs.readfile(meta) ?? ''); } catch (e) { raw = null; }
	let doc = validate_metadata(raw);
	if (!doc) { cleanup(); return fail_check(cfg, old, now, 'invalid_metadata'); }
	cleanup();
	let state = {
		schema: SCHEMA, status: 'ok', checked: now, tried: now,
		latest: doc.latest, changelog: doc.changelog, available: keys(doc.releases),
		sets: doc.sets ? keys(doc.sets) : []
	};
	if (doc.sets) {
		let set_modules = {};
		for (let ver in keys(doc.sets)) set_modules[ver] = keys(doc.sets[ver]);
		state.set_modules = set_modules;
	}
	if (!write_state(cfg, state)) return fail_check(cfg, old, now, 'storage');
	return view(cfg);
};

function set_step(job, id, status, detail) {
	for (let s in job.steps)
		if (s.id == id) { s.status = status; if (detail != null) s.detail = detail; }
}

function add_step(job, id, text) {
	for (let s in job.steps) if (s.id == id) return;
	push(job.steps, { id, text, status: 'pending' });
}

function tail_lines(out, n) {
	let lines = [];
	for (let l in split(out ?? '', '\n')) {
		l = trim(replace(l, /\s+$/, ''));
		if (l !== '') push(lines, length(l) > 200 ? substr(l, 0, 197) + '...' : l);
	}
	let res = [];
	for (let i = max(0, length(lines) - n); i < length(lines); i++) push(res, lines[i]);
	return res;
}

function download_verified(urls, dest, entry) {
	for (let url in urls) {
		fs.unlink(dest);
		let r = sh(`wget -q -T 60 -O ${shq(dest)} ${shq(url)} >/dev/null 2>&1`);
		let st = fs.stat(dest);
		if (r.rc != 0 || !st || st.size != entry.size) continue;
		let h = sh(`sha256sum ${shq(dest)} 2>/dev/null | cut -d' ' -f1`);
		if (trim(h.out) != entry.sha256) continue;
		return true;
	}
	fs.unlink(dest);
	return false;
}

function install_file(kind, file, downgrade, force) {
	let cmd;
	if (kind == 'apk')
		cmd = `apk --no-network add --force-non-repository --allow-untrusted${force ? ' --force-reinstall' : ''} ${shq(file)}`;
	else
		cmd = `opkg ${force ? '--force-reinstall ' : (downgrade ? '--force-downgrade ' : '')}install ${shq(file)}`;
	let r = sh(cmd + ' 2>&1');
	return { ok: r.rc == 0, out: r.out };
}

function cleanup_stage(stage) {
	system('rm -rf ' + shq(stage));
}

function finish_job(cfg, job, ok, error, reason, extra) {
	job.done = true;
	job.ok = ok;
	job.error = error;
	job.reason = reason;
	job.t1 = time();
	if (type(extra) == 'object') for (let k in keys(extra)) job[k] = extra[k];
	write_job_owned(cfg, job);
	// Release only our own lock and only while this job is still current.
	if (job_is_current(cfg, job.id))
		lock_release(cfg, 'job:' + job.id);
}

// ---- split package safety (pilot only) ----
// When any split module package is installed, a core-only update would strand
// it. Require signed matching sets for both the running and target releases,
// stage every artifact, and keep a recovery journal across install mutations.

function parse_df(out) {
	let found = null;
	for (let raw in split(out ?? '', '\n')) {
		let line = trim(replace(raw, /\r$/, ''));
		if (!line || match(line, /^Filesystem\s/)) continue;
		let cols = split(line, /\s+/);
		if (length(cols) < 4 || !match(cols[3], /^[0-9]+$/)) continue;
		found = +cols[3];
	}
	return found != null && found >= 0 ? found : null;
}

export function free_kb(path) {
	let r = sh('df -Pk ' + shq(path) + ' 2>/dev/null');
	return r.rc == 0 ? parse_df(r.out) : null;
};

export function storage_path(cfg) {
	let root = cfg.root || '';
	let ov = root ? root + '/overlay' : '/overlay';
	if (fs.stat(ov)) return ov;
	return root || '/';
};

export function native_lock_busy(path) {
	let st = fs.lstat(path);
	if (!st) return false;
	if (st.type != 'file') return true;
	let f = null;
	try { f = fs.open(path, 'r'); } catch (e) { return true; }
	if (!f) return true;
	let acquired = false;
	try { acquired = f.lock('xn'); } catch (e) { acquired = false; }
	f.close();
	return !acquired;
};

function split_healthy(cfg, want, required) {
	let h = healthy(cfg, want);
	if (!h.ok) return h;
	let map = pmc_installed(cfg);
	for (let id in required) {
		let def = module_def(id);
		if (!def || map[def.pkg] != want) return { ok: false, why: 'modules' };
	}
	return { ok: true };
}

function valid_journal_entry(e) {
	if (type(e) != 'object') return null;
	if (type(e.sha256) != 'string' || !match(e.sha256, SHA_RE)) return null;
	let size = e.size;
	if ((type(size) != 'int' && type(size) != 'double') || !(size > 0 && size <= MAX_PKG) || size != int(size)) return null;
	return { sha256: e.sha256, size: +size };
}

export function read_split_journal(cfg) {
	let path = split_journal_path(cfg);
	let st = fs.lstat(path);
	if (!st || st.type != 'file' || st.size <= 0 || st.size > 65536) return null;
	let raw = null;
	try { raw = json(fs.readfile(path, 65536) ?? ''); } catch (e) { raw = null; }
	if (type(raw) != 'object' || raw.schema != SCHEMA) return null;
	if (type(raw.job) != 'string' || !match(raw.job, JOB_RE)) return null;
	if (!parse_version(raw.from) || !parse_version(raw.to)) return null;
	if (raw.kind != 'apk' && raw.kind != 'ipk') return null;
	if (type(raw.modules) != 'array' || !length(raw.modules)) return null;
	let modules = [];
	for (let id in raw.modules) {
		if (type(id) != 'string' || !module_def(id) || index(modules, id) >= 0) return null;
		push(modules, id);
	}
	if (type(raw.old) != 'object' || type(raw.old.modules) != 'object') return null;
	let core = valid_journal_entry(raw.old.core);
	if (!core) return null;
	let mods = {};
	for (let id in modules) {
		let e = valid_journal_entry(raw.old.modules[id]);
		if (!e) return null;
		mods[id] = e;
	}
	return { schema: SCHEMA, job: raw.job, from: raw.from, to: raw.to, kind: raw.kind,
		modules: modules, old: { core: core, modules: mods } };
};

function write_split_journal(cfg, job, kind, plan, required) {
	let old = { core: { sha256: plan.oldCore.sha256, size: plan.oldCore.size }, modules: {} };
	for (let id in required)
		old.modules[id] = { sha256: plan.old[id].sha256, size: plan.old[id].size };
	let j = { schema: SCHEMA, job: job.id, from: job.from, to: job.to, kind: kind,
		modules: required, old: old };
	return write_atomic(split_journal_path(cfg), sprintf('%J\n', j), 0o600);
}

function recovery_check(cfg, needBytes) {
	let root = recovery_root(cfg);
	if (type(root) != 'string' || !match(root, /^\/[A-Za-z0-9._@+:-]+(\/[A-Za-z0-9._@+:-]+)*$/))
		return 'The update recovery path is invalid.';
	let base = cfg.root || '';
	let cur = '', existing = null;
	for (let part in split(root, '/')) {
		if (!length(part)) continue;
		cur += '/' + part;
		let st = fs.lstat(cur);
		let inside = !base || cur == base || substr(cur, 0, length(base) + 1) == base + '/';
		if (!st) {
			if (inside) break;
			continue;
		}
		if (inside) {
			if (st.type == 'link') return 'The update recovery path must not contain symbolic links.';
			if (st.type != 'directory') return 'The update recovery path is not a directory.';
			if (cur == root && (st.mode & 0o077)) return 'The update recovery directory permissions are too open.';
		}
		if (st.type == 'directory') existing = cur;
	}
	if (!existing) return 'The update recovery path is unavailable.';
	if (!fs.access(existing, 'w')) return 'The update recovery path is not writable.';
	let kb = free_kb(existing);
	let need = max(1, int((needBytes + 1023) / 1024));
	if (kb == null) return 'Free space on the update recovery storage could not be determined.';
	if (kb < need) return 'Not enough free space for update recovery.';
	return null;
}

function safe_recovery_root(cfg, create) {
	let root = recovery_root(cfg);
	if (type(root) != 'string' || !match(root, /^\/[A-Za-z0-9._@+:-]+(\/[A-Za-z0-9._@+:-]+)*$/)) return null;
	let base = cfg.root || '';
	let cur = '';
	for (let part in split(root, '/')) {
		if (!length(part)) continue;
		cur += '/' + part;
		let inside = !base || cur == base || substr(cur, 0, length(base) + 1) == base + '/';
		if (!inside) continue;
		let st = fs.lstat(cur);
		if (st) {
			if (st.type != 'directory') return null;
			continue;
		}
		if (!create) return null;
		if (!fs.mkdir(cur, 0o700)) {
			st = fs.lstat(cur);
			if (!st || st.type != 'directory') return null;
			continue;
		}
		fs.chmod(cur, 0o700);
	}
	let st = fs.lstat(root);
	if (!st || st.type != 'directory' || (st.mode & 0o077)) return null;
	return root;
}

function file_sha256(path) {
	let r = sh('sha256sum ' + shq(path) + " 2>/dev/null | cut -d' ' -f1");
	let h = trim(r.out ?? '');
	return match(h, SHA_RE) ? h : null;
}

function copy_verified(src, dest, entry) {
	let st = fs.lstat(src);
	if (!st || st.type != 'file' || st.size != entry.size) return false;
	if (file_sha256(src) != entry.sha256) return false;
	let data;
	try { data = fs.readfile(src, entry.size + 1); } catch (e) { data = null; }
	if (data == null || length(data) != entry.size) return false;
	let f = fs.open(dest, 'wx', 0o600);
	if (!f) return false;
	let ok = f.write(data) == length(data);
	if (ok) f.flush();
	f.close();
	if (!ok || !fs.chmod(dest, 0o600)) { fs.unlink(dest); return false; }
	if (file_sha256(dest) != entry.sha256) { fs.unlink(dest); return false; }
	return true;
}

function remove_recovery_job(cfg, id) {
	let root = recovery_root(cfg);
	let rst = fs.lstat(root);
	if (!rst) return true;
	if (rst.type != 'directory' || (rst.mode & 0o077) || !fs.access(root, 'w')) return false;
	let dir = root + '/' + id;
	let st = fs.lstat(dir);
	if (!st) return true;
	if (st.type != 'directory' || (st.mode & 0o077)) return false;
	let names = fs.lsdir(dir) ?? [];
	for (let n in names) {
		if (!match(n, /^(current|old-[a-z0-9-]+)\.(apk|ipk)$/)) return false;
		let p = dir + '/' + n;
		let fst = fs.lstat(p);
		if (!fst || fst.type != 'file') return false;
		if (!fs.unlink(p)) return false;
	}
	return !!fs.rmdir(dir);
}

function cleanup_recovery(cfg, id) {
	let jp = split_journal_path(cfg);
	let ok = remove_recovery_job(cfg, id);
	if (!ok) return false;
	let st = fs.lstat(jp);
	if (st) {
		if (st.type != 'file') return false;
		if (!fs.unlink(jp)) return false;
	}
	let root = recovery_root(cfg);
	let rst = fs.lstat(root);
	if (rst && rst.type == 'directory' && !(rst.mode & 0o077)) fs.rmdir(root);
	return true;
}

function prepare_recovery(cfg, job, kind, plan, required) {
	let root = safe_recovery_root(cfg, true);
	if (!root) return { ok: false, error: 'recovery', reason: 'The update recovery directory is unavailable or unsafe.' };
	let dir = root + '/' + job.id;
	if (fs.lstat(dir)) return { ok: false, error: 'recovery', reason: 'The update recovery directory already exists.' };
	if (!fs.mkdir(dir, 0o700) || !fs.chmod(dir, 0o700))
		return { ok: false, error: 'recovery', reason: 'The update recovery directory could not be created.' };
	let ext = kind == 'apk' ? 'apk' : 'ipk';
	let stage = cfg.dir + '/stage-' + job.id;
	let files = [ { src: stage + '/current.' + ext, dest: dir + '/current.' + ext, entry: plan.oldCore } ];
	for (let id in required) {
		let e = plan.old[id];
		if (!e) { remove_recovery_job(cfg, job.id); return { ok: false, error: 'recovery', reason: 'The previous update packages are unavailable.' }; }
		push(files, { src: stage + '/old-' + id + '.' + ext, dest: dir + '/old-' + id + '.' + ext, entry: e });
	}
	for (let f in files) {
		if (!copy_verified(f.src, f.dest, f.entry)) {
			remove_recovery_job(cfg, job.id);
			return { ok: false, error: 'recovery', reason: 'The previous update packages could not be saved for recovery.' };
		}
	}
	return { ok: true, dir: dir };
}

function split_preflight(cfg, doc, kind, from, to, split) {
	let blockers = [];
	let block = function(text) { if (text && index(blockers, text) < 0) push(blockers, text); };
	for (let m in split)
		if (m.version != from) block('The installed EasyWRT packages do not match EasyWRT ' + from + '.');
	let fromSet = doc.sets ? doc.sets[from] : null;
	let toSet = doc.sets ? doc.sets[to] : null;
	if (!fromSet || !toSet)
		block('This update does not include signed matching packages for both ' + from + ' and ' + to + '.');
	let req = {}, visited = {};
	let queue = [];
	for (let m in split) {
		push(queue, { id: m.id, set: fromSet, label: from });
		push(queue, { id: m.id, set: toSet, label: to });
	}
	while (length(queue)) {
		let item = queue[0];
		let q = [];
		for (let i = 1; i < length(queue); i++) push(q, queue[i]);
		queue = q;
		let id = item.id, set = item.set, label = item.label;
		if (!set) continue;
		let e = set[id];
		if (!e) {
			block('The signed release metadata does not include a matching ' + module_def(id).pkg + ' package for ' + label + '.');
			continue;
		}
		let vkey = label + '/' + id;
		if (visited[vkey]) continue;
		visited[vkey] = true;
		req[id] = true;
		for (let dep in e.depends) {
			if (dep == PKG_NAME) continue;
			let found = null;
			for (let oid in keys(set)) {
				if (set[oid].package == dep) { found = oid; break; }
			}
			if (!found) { block('Missing dependency ' + dep + ' in the signed release metadata.'); continue; }
			push(queue, { id: found, set: set, label: label });
		}
	}
	let required = [];
	for (let def in SPLIT_MODULES)
		if (req[def.id]) push(required, def.id);
	let installedMap = pmc_installed(cfg);
	for (let id in required) {
		let def = module_def(id);
		if (!installedMap[def.pkg]) block('Missing dependency: ' + def.pkg + '.');
		else if (installedMap[def.pkg] != from)
			block('The installed EasyWRT packages do not match EasyWRT ' + from + '.');
	}
	let oldCore = doc.releases[from][kind];
	let newCore = doc.releases[to][kind];
	let old = {}, neu = {};
	let total = oldCore.size + newCore.size;
	for (let id in required) {
		let of = fromSet && fromSet[id] ? fromSet[id][kind] : null;
		let nf = toSet && toSet[id] ? toSet[id][kind] : null;
		if (!of || !nf) {
			block('A matching ' + module_def(id).pkg + ' package is not available for this router.');
			continue;
		}
		old[id] = of; neu[id] = nf;
		total += of.size + nf.size;
	}
	let need = max(1, int((total + 1023) / 1024));
	let recoveryBytes = oldCore.size + 4096;
	for (let id in required) if (old[id]) recoveryBytes += old[id].size;
	if (!length(blockers)) {
		let tp = free_kb(cfg.dir);
		if (tp == null) block('Free space on /tmp could not be determined.');
		else if (tp < need) block('Not enough free space on /tmp.');
		let storage = storage_path(cfg);
		let ov = free_kb(storage);
		if (ov == null) block('Free space on ' + storage + ' could not be determined.');
		else if (ov < need) block('Not enough free space on ' + storage + '.');
		let rp = recovery_check(cfg, recoveryBytes);
		if (rp) block(rp);
		if (native_lock_busy(cfg.opkg_lock) || native_lock_busy(cfg.apk_lock))
			block('The package manager is busy.');
	}
	return { ok: length(blockers) == 0, blockers: blockers, required: required,
		oldCore: oldCore, newCore: newCore, old: old, new: neu, need: need,
		recoveryNeed: recoveryBytes };
}

function split_recheck(cfg, plan, from) {
	let map = pmc_installed(cfg);
	if (map[PKG_NAME] != from) return 'The installed version changed. Check again.';
	for (let id in plan.required) {
		let def = module_def(id);
		if (map[def.pkg] != from) return 'The installed EasyWRT packages changed. Check again.';
	}
	if (native_lock_busy(cfg.opkg_lock) || native_lock_busy(cfg.apk_lock))
		return 'The package manager is busy.';
	if (free_kb(cfg.dir) == null) return 'Free space on /tmp could not be determined.';
	let storage = storage_path(cfg);
	let ov = free_kb(storage);
	if (ov == null) return 'Free space on ' + storage + ' could not be determined.';
	if (ov < plan.need) return 'Not enough free space on ' + storage + '.';
	return recovery_check(cfg, plan.recoveryNeed ?? plan.need * 1024);
}

function recover_split_job(cfg, job) {
	let j = read_split_journal(cfg);
	if (!j) return { ok: false, error: 'recovery', reason: 'The interrupted update record is invalid.' };
	let root = recovery_root(cfg);
	let rst = fs.lstat(root);
	if (!rst || rst.type != 'directory' || (rst.mode & 0o077))
		return { ok: false, error: 'recovery', reason: 'The update recovery directory is unavailable or unsafe.' };
	let stage = root + '/' + j.job;
	let ext = j.kind == 'apk' ? 'apk' : 'ipk';
	let expected = {};
	expected['current.' + ext] = true;
	for (let id in j.modules) expected['old-' + id + '.' + ext] = true;
	let dst = fs.lstat(stage);
	if (dst) {
		if (dst.type != 'directory' || (dst.mode & 0o077))
			return { ok: false, error: 'recovery', reason: 'The previous update packages are unavailable.' };
		for (let n in (fs.lsdir(stage) ?? []))
			if (!expected[n])
				return { ok: false, error: 'recovery', reason: 'The update recovery directory contains unexpected files.' };
	}
	let map = installed_map(cfg);
	if (!map) return { ok: false, error: 'recovery', reason: 'The installed packages could not be read.' };
	let atFrom = map[PKG_NAME] == j.from;
	let atTo = map[PKG_NAME] == j.to;
	for (let id in j.modules) {
		if (map[module_def(id).pkg] != j.from) atFrom = false;
		if (map[module_def(id).pkg] != j.to) atTo = false;
	}
	if (atTo) {
		let hn = split_healthy(cfg, j.to, j.modules);
		if (hn.ok) {
			if (!cleanup_recovery(cfg, j.job))
				return { ok: false, error: 'recovery_cleanup', reason: 'The update is installed, but its temporary update files could not be removed. Retry cleanup to finish.' };
			cleanup_stage(cfg.dir + '/stage-' + j.job);
			return { ok: true, outcome: 'kept_to' };
		}
	}
	if (atFrom) {
		let hf = split_healthy(cfg, j.from, j.modules);
		if (hf.ok) {
			if (!cleanup_recovery(cfg, j.job))
				return { ok: false, error: 'recovery_cleanup', reason: 'The previous version is in place, but its temporary update files could not be removed. Retry cleanup to finish.' };
			cleanup_stage(cfg.dir + '/stage-' + j.job);
			return { ok: true, outcome: 'already_from' };
		}
	}
	if (!dst)
		return { ok: false, error: 'recovery', reason: 'The previous update packages are unavailable.' };
	let files = [ { path: stage + '/current.' + ext, entry: j.old.core } ];
	for (let id in j.modules)
		push(files, { path: stage + '/old-' + id + '.' + ext, entry: j.old.modules[id] });
	for (let f in files) {
		let st = fs.lstat(f.path);
		if (!st || st.type != 'file' || st.size != f.entry.size)
			return { ok: false, error: 'recovery', reason: 'The previous update packages are unavailable.' };
		if (file_sha256(f.path) != f.entry.sha256)
			return { ok: false, error: 'recovery', reason: 'The previous update packages do not match the signed release metadata.' };
	}
	let force = atFrom;
	let back = install_file(j.kind, stage + '/current.' + ext, !atFrom, force);
	if (!back.ok) return { ok: false, error: 'rollback_failed', reason: 'Could not restore EasyWRT ' + j.from + '.' };
	for (let id in j.modules) {
		let r = install_file(j.kind, stage + '/old-' + id + '.' + ext, !atFrom, force);
		if (!r.ok) return { ok: false, error: 'rollback_failed', reason: 'Could not restore the previous EasyWRT packages.' };
	}
	let h = split_healthy(cfg, j.from, j.modules);
	if (!h.ok) return { ok: false, error: 'rollback_failed', reason: 'The previous EasyWRT packages did not answer the health check.' };
	if (!cleanup_recovery(cfg, j.job))
		return { ok: false, error: 'recovery_cleanup', reason: 'The previous version is in place, but its temporary update files could not be removed. Retry cleanup to finish.' };
	cleanup_stage(cfg.dir + '/stage-' + j.job);
	return { ok: true, outcome: 'restored' };
}

export function run_job(cfg, id) {
	let job = read_job(cfg);
	if (!job || job.id != id || !match(id ?? '', JOB_RE)) return;
	let token = 'job:' + id;
	let journalExists = journal_present(cfg);
	let splitNow = installed_split(cfg);
	let needLock = cfg.pilot_lock || length(splitNow) > 0 || journalExists ||
		lock_owner(cfg) == token || !!fs.stat(cfg.lock);
	let held = false;
	if (needLock) {
		if (lock_owner(cfg) == token) held = true;
		else if (lock_acquire_or_recover(cfg, token)) held = true;
		if (!held) {
			// Never remove or take over a live lock owned by another operation.
			finish_job(cfg, job, false, 'running', 'Another package operation is in progress.');
			return;
		}
	}
	let p = pid();
	job.pid = +p;
	job.started = time();
	let published = held
		? lock_with_guard(cfg, () => lock_owner(cfg) == token && write_job_owned(cfg, job))
		: write_job_owned(cfg, job);
	if (!published) {
		if (held && job_is_current(cfg, id)) lock_release(cfg, token);
		return;
	}
	let stage = cfg.dir + '/stage-' + id;
	let cleaned = false;
	let tidy = () => { if (!cleaned) { cleaned = true; cleanup_stage(stage); } };
	let log = [];
	let journalWritten = false;

	try {
		if (!ensure_dir(cfg.dir) || !ensure_dir(stage)) {
			set_step(job, 'metadata', 'failed', 'Could not create the update workspace.');
			finish_job(cfg, job, false, 'metadata', 'Could not create the update workspace.');
			tidy(); return;
		}
		if (job.recovery === true) {
			set_step(job, 'recovery', 'running');
			write_job_owned(cfg, job);
			let rec = recover_split_job(cfg, job);
			if (rec.ok) {
				set_step(job, 'recovery', 'ok');
				let step = job.steps && job.steps[0];
				if (step && step.id == 'recovery') {
					if (rec.outcome == 'kept_to') {
						step.text = `Keep ${job.to} after an interrupted update`;
						step.detail = 'The new version is already installed and passed the health check.';
					} else if (rec.outcome == 'already_from') {
						step.text = `Keep ${job.from} after an interrupted update`;
						step.detail = 'The previous version is still running.';
					}
				}
				let restored = rec.outcome == 'restored';
				finish_job(cfg, job, true, null, null, { recovered: true,
					rolled_back: restored, unchanged: !restored });
			} else {
				set_step(job, 'recovery', 'failed', rec.reason);
				finish_job(cfg, job, false, rec.error, rec.reason);
			}
			tidy();
			return;
		}
		if (journalExists) {
			let why = 'An interrupted update must be recovered before another update.';
			set_step(job, 'metadata', 'failed', why);
			finish_job(cfg, job, false, 'recovery', why);
			tidy(); return;
		}
		let kind = package_kind(cfg);
		if (!kind) {
			set_step(job, 'metadata', 'failed', 'No supported package manager.');
			finish_job(cfg, job, false, 'metadata', 'No supported package manager.');
			tidy(); return;
		}

		// 1. signed metadata
		set_step(job, 'metadata', 'running');
		write_job_owned(cfg, job);
		let metaFile = stage + '/update.json';
		let sigFile = stage + '/update.json.sig';
		let get = (url, out, max) => {
			fs.unlink(out);
			let r = sh(`wget -q -T 15 -O ${shq(out)} ${shq(url)} >/dev/null 2>&1`);
			let st = fs.stat(out);
			return r.rc == 0 && st && st.size > 0 && st.size <= max;
		};
		if (!get(cfg.base + 'update.json', metaFile, MAX_META) ||
			!get(cfg.base + 'update.json.sig', sigFile, 8192)) {
			set_step(job, 'metadata', 'failed', 'Could not download signed release metadata.');
			finish_job(cfg, job, false, 'metadata', 'Could not download signed release metadata.');
			tidy(); return;
		}
		let verify = sh(`usign -V -m ${shq(metaFile)} -p ${shq(cfg.pubkey)} -x ${shq(sigFile)} >/dev/null 2>&1`);
		if (verify.rc != 0) {
			set_step(job, 'metadata', 'failed', 'The release signature is not valid.');
			finish_job(cfg, job, false, 'metadata', 'The release signature is not valid.');
			tidy(); return;
		}
		let raw;
		try { raw = json(fs.readfile(metaFile) ?? ''); } catch (e) { raw = null; }
		let doc = validate_metadata(raw);
		if (!doc || doc.latest != job.to) {
			set_step(job, 'metadata', 'failed', 'The release metadata is invalid or changed. Check again.');
			finish_job(cfg, job, false, 'metadata', 'The release metadata is invalid or changed. Check again.');
			tidy(); return;
		}
		if (installed_version(cfg) != job.from) {
			set_step(job, 'metadata', 'failed', 'The installed version changed. Check again.');
			finish_job(cfg, job, false, 'metadata', 'The installed version changed. Check again.');
			tidy(); return;
		}
		if (!doc.releases[job.from] || !doc.releases[job.to]) {
			set_step(job, 'metadata', 'failed', 'This release does not include the running version for rollback.');
			finish_job(cfg, job, false, 'metadata', 'This release does not include the running version for rollback.');
			tidy(); return;
		}
		set_step(job, 'metadata', 'ok');
		write_job_owned(cfg, job);

		let inventory = installed_map(cfg);
		if (!inventory) {
			add_step(job, 'preflight', 'Verify installed packages');
			set_step(job, 'preflight', 'failed', 'The installed packages could not be read. Check again.');
			finish_job(cfg, job, false, 'preflight', 'The installed packages could not be read. Check again.');
			tidy(); return;
		}
		let split = split_from_map(inventory);
		if (!length(split) && inventory[PKG_NAME] != job.from) {
			add_step(job, 'preflight', 'Verify installed packages');
			set_step(job, 'preflight', 'failed', 'The installed EasyWRT packages could not be verified. Check again.');
			finish_job(cfg, job, false, 'preflight', 'The installed EasyWRT packages could not be verified. Check again.');
			tidy(); return;
		}
		let plan = null;
		if (length(split)) {
			add_step(job, 'preflight', 'Verify matching split packages and rollback set');
			set_step(job, 'preflight', 'running');
			write_job_owned(cfg, job);
			plan = split_preflight(cfg, doc, kind, job.from, job.to, split);
			if (!plan.ok) {
				set_step(job, 'preflight', 'failed', plan.blockers[0]);
				finish_job(cfg, job, false, 'preflight', plan.blockers[0]);
				tidy(); return;
			}
			set_step(job, 'preflight', 'ok');
			write_job_owned(cfg, job);
		}

		// 2. stage verified current and new packages
		set_step(job, 'stage', 'running');
		write_job_owned(cfg, job);
		let oldEntry = doc.releases[job.from][kind];
		let newEntry = doc.releases[job.to][kind];
		let ext = kind == 'apk' ? 'apk' : 'ipk';
		let oldFile = stage + '/current.' + ext;
		let newFile = stage + '/new.' + ext;
		let urls = (version, entry) => [
			cfg.pkg_base + 'v' + version + '/packages/' + entry.file,
			cfg.release_base + 'v' + version + '/' + entry.file
		];
		if (!download_verified(urls(job.from, oldEntry), oldFile, oldEntry)) {
			set_step(job, 'stage', 'failed', `Could not download and verify ${job.from}.`);
			finish_job(cfg, job, false, 'stage', `Could not download and verify ${job.from}.`);
			tidy(); return;
		}
		if (!download_verified(urls(job.to, newEntry), newFile, newEntry)) {
			set_step(job, 'stage', 'failed', `Could not download and verify ${job.to}.`);
			finish_job(cfg, job, false, 'stage', `Could not download and verify ${job.to}.`);
			tidy(); return;
		}
		if (plan) {
			for (let mid in plan.required) {
				let oldDest = stage + '/old-' + mid + '.' + ext;
				let newDest = stage + '/new-' + mid + '.' + ext;
				if (!download_verified(urls(job.from, plan.old[mid]), oldDest, plan.old[mid])) {
					set_step(job, 'stage', 'failed', `Could not download and verify the matching ${mid} package for ${job.from}.`);
					finish_job(cfg, job, false, 'stage', `Could not download and verify the matching ${mid} package for ${job.from}.`);
					tidy(); return;
				}
				if (!download_verified(urls(job.to, plan.new[mid]), newDest, plan.new[mid])) {
					set_step(job, 'stage', 'failed', `Could not download and verify the matching ${mid} package for ${job.to}.`);
					finish_job(cfg, job, false, 'stage', `Could not download and verify the matching ${mid} package for ${job.to}.`);
					tidy(); return;
				}
			}
		}
		set_step(job, 'stage', 'ok');
		write_job_owned(cfg, job);

		if (plan) {
			let recheck = split_recheck(cfg, plan, job.from);
			if (recheck) {
				set_step(job, 'preflight', 'failed', recheck);
				finish_job(cfg, job, false, 'preflight', recheck);
				tidy(); return;
			}
		}
		else {
			let inv = installed_map(cfg);
			if (!inv || inv[PKG_NAME] != job.from) {
				let why = inv ? 'The installed version changed. Check again.' : 'The installed packages could not be read. Check again.';
				add_step(job, 'preflight', 'Verify installed packages');
				set_step(job, 'preflight', 'failed', why);
				finish_job(cfg, job, false, 'preflight', why);
				tidy(); return;
			}
		}

		// 3. install new package set
		set_step(job, 'install', 'running');
		write_job_owned(cfg, job);
		if (plan) {
			let saved = prepare_recovery(cfg, job, kind, plan, plan.required);
			if (!saved.ok) {
				set_step(job, 'install', 'failed', saved.reason);
				finish_job(cfg, job, false, 'stage', saved.reason);
				tidy(); return;
			}
			if (!write_split_journal(cfg, job, kind, plan, plan.required)) {
				let cleaned = cleanup_recovery(cfg, job.id);
				let why = cleaned ? 'Could not record the update recovery state.'
					: 'Could not record the update recovery state or remove its recovery files.';
				set_step(job, 'install', 'failed', why);
				finish_job(cfg, job, false, 'stage', why);
				if (cleaned) tidy(); return;
			}
			journalWritten = true;
		}
		let inst = install_file(kind, newFile);
		let instOk = inst.ok;
		if (inst.out != '') log = tail_lines(inst.out, 15);
		if (instOk && plan) {
			for (let mid in plan.required) {
				let r = install_file(kind, stage + '/new-' + mid + '.' + ext);
				if (r.out != '') log = tail_lines(r.out, 15);
				if (!r.ok) { instOk = false; break; }
			}
		}
		set_step(job, 'install', instOk ? 'ok' : 'failed', instOk ? null : 'The package manager could not install the new version.');
		write_job_owned(cfg, job);

		// 4. health
		let health = { ok: false, why: instOk ? 'not checked' : 'install failed' };
		if (instOk) {
			set_step(job, 'health', 'running');
			write_job_owned(cfg, job);
			health = plan ? split_healthy(cfg, job.to, plan.required) : healthy(cfg, job.to);
			set_step(job, 'health', health.ok ? 'ok' : 'failed',
				health.ok ? null : 'The new version did not answer the health check.');
			write_job_owned(cfg, job);
		}
		else {
			set_step(job, 'health', 'failed', 'The install did not finish.');
			write_job_owned(cfg, job);
		}
		if (instOk && health.ok) {
			if (journalWritten && !cleanup_recovery(cfg, job.id)) {
				finish_job(cfg, job, false, 'cleanup_failed',
					'The new version is installed, but its temporary update files could not be removed. Retry cleanup to finish.');
				return;
			}
			finish_job(cfg, job, true, null, null, { tail: log });
			tidy();
			return;
		}

		// 5. rollback
		add_step(job, 'rollback', 'Restore ' + job.from);
		set_step(job, 'rollback', 'running');
		write_job_owned(cfg, job);
		let current = installed_version(cfg);
		let stillFrom = plan ? split_healthy(cfg, job.from, plan.required).ok : healthy(cfg, job.from).ok;
		let restored = false;
		if (current == job.from && stillFrom) {
			set_step(job, 'rollback', 'ok', 'The current version is still running.');
			restored = false;
			if (journalWritten && !cleanup_recovery(cfg, job.id)) {
				finish_job(cfg, job, false, 'recovery_cleanup',
					'The previous version is still running, but its temporary update files could not be removed. Retry cleanup to finish.');
				return;
			}
			finish_job(cfg, job, false, instOk ? 'health' : 'install',
				instOk ? 'The new version did not answer the health check.' : 'The package manager could not install the new version.',
				{ rolled_back: false, unchanged: true, tail: log });
			tidy();
			return;
		}
		let back = install_file(kind, oldFile, true);
		let backOk = back.ok;
		if (back.out != '') log = tail_lines(back.out, 15);
		if (backOk && plan) {
			for (let mid in plan.required) {
				let r = install_file(kind, stage + '/old-' + mid + '.' + ext, true);
				if (r.out != '') log = tail_lines(r.out, 15);
				if (!r.ok) { backOk = false; break; }
			}
		}
		let backHealth = backOk ? (plan ? split_healthy(cfg, job.from, plan.required) : healthy(cfg, job.from)) : { ok: false };
		restored = backOk && backHealth.ok;
		let cleanupOk = !(restored && journalWritten) || cleanup_recovery(cfg, job.id);
		set_step(job, 'rollback', restored ? 'ok' : 'failed',
			restored ? null : `Could not restore ${job.from}.`);
		write_job_owned(cfg, job);
		if (restored && !cleanupOk) {
			finish_job(cfg, job, false, 'recovery_cleanup',
				`Restored ${job.from}, but its temporary update files could not be removed. Retry cleanup to finish.`,
				{ rolled_back: true, tail: log });
			return;
		}
		finish_job(cfg, job, false, restored ? (instOk ? 'health' : 'install') : 'rollback_failed',
			restored ? (instOk ? 'The new version did not answer the health check.' : 'The package manager could not install the new version.')
				: `Could not restore ${job.from}.`,
			{ rolled_back: restored, tail: log });
		// Keep the staged rollback set and journal if restoration failed so a
		// later start_job can retry recovery from the same verified artifacts.
		if (!(journalWritten && !restored)) tidy();
	} catch (e) {
		finish_job(cfg, job, false, 'internal', 'The update job stopped unexpectedly.');
		if (!journal_present(cfg)) tidy();
	}
};

export function start_job(cfg) {
	let tag = '';
	try { tag = substr(trim(fs.readfile('/proc/sys/kernel/random/uuid') ?? ''), 0, 8); } catch (e) {}
	let id = 'u' + time() + '-' + pid() + (tag !== '' ? '-' + tag : '');
	let token = 'job:' + id;
	let split = installed_split(cfg);
	let journal = journal_present(cfg);
	let locked = false;
	let needLock = cfg.pilot_lock || length(split) > 0 || journal;
	if (!needLock && !!fs.stat(cfg.lock) && lock_owner(cfg) != token && !lock_is_stale(cfg))
		return { ok: false, error: 'running', job: job_view(cfg, read_job(cfg)) };
	if (needLock) {
		if (!lock_acquire_or_recover(cfg, token))
			return { ok: false, error: 'running', job: job_view(cfg, read_job(cfg)) };
		locked = true;
	}
	if (journal) {
		let j = read_split_journal(cfg);
		if (!j) {
			if (locked) lock_release(cfg, token);
			return { ok: false, error: 'recovery', job: job_view(cfg, read_job(cfg)) };
		}
		let prev = read_job(cfg);
		let cleanup = !!(prev && prev.done && !prev.ok &&
			(prev.error == 'cleanup_failed' || prev.error == 'recovery_cleanup'));
		let rjob = {
			schema: SCHEMA, id, from: j.from, to: j.to, t0: time(), done: false, ok: null,
			pid: null, recovery: true, cleanup: cleanup, steps: [
				{ id: 'recovery', text: cleanup ? 'Finish update cleanup' : `Restore ${j.from} after an interrupted update`, status: 'pending' }
			]
		};
		if (!write_job(cfg, rjob)) {
			if (locked) lock_release(cfg, token);
			return { ok: false, error: 'storage', job: null };
		}
		let rdoc = {
			name: 'easywrt-update-job',
			instances: {
				run: { command: [ '/bin/sh', '-c', `/usr/bin/ucode /usr/libexec/easywrt-update run ${id} </dev/null >/dev/null 2>&1` ] }
			}
		};
		let rjson = sprintf('%J', rdoc);
		system(`ubus -t 5 call service delete ${shq(sprintf('%J', { name: 'easywrt-update-job' }))} >/dev/null 2>&1 </dev/null`);
		system(`(ubus -t 5 call service set ${shq(rjson)} >/dev/null 2>&1 </dev/null &) >/dev/null 2>&1`);
		return { ok: true, job: job_view(cfg, rjob) };
	}
	let v = view(cfg, locked ? token : null);
	if (!v.can_install) {
		if (locked) lock_release(cfg, token);
		return { ok: false, error: v.why, job: v.job };
	}
	let steps = [
		{ id: 'metadata', text: 'Download and verify signed release metadata', status: 'pending' }
	];
	if (length(split))
		push(steps, { id: 'preflight', text: 'Verify matching split packages and rollback set', status: 'pending' });
	push(steps, { id: 'stage', text: `Download and verify ${v.current} and ${v.latest} packages`, status: 'pending' });
	push(steps, { id: 'install', text: `Install ${v.latest}`, status: 'pending' });
	push(steps, { id: 'health', text: 'Check EasyWRT health', status: 'pending' });
	let job = {
		schema: SCHEMA, id, from: v.current, to: v.latest, t0: time(), done: false, ok: null,
		pid: null, steps: steps
	};
	if (!write_job(cfg, job)) {
		if (locked) lock_release(cfg, token);
		return { ok: false, error: 'storage', job: null };
	}
	let doc = {
		name: 'easywrt-update-job',
		instances: {
			run: { command: [ '/bin/sh', '-c', `/usr/bin/ucode /usr/libexec/easywrt-update run ${id} </dev/null >/dev/null 2>&1` ] }
		}
	};
	let jsonText = sprintf('%J', doc);
	system(`ubus -t 5 call service delete ${shq(sprintf('%J', { name: 'easywrt-update-job' }))} >/dev/null 2>&1 </dev/null`);
	system(`(ubus -t 5 call service set ${shq(jsonText)} >/dev/null 2>&1 </dev/null &) >/dev/null 2>&1`);
	// Return before the job can install and reload rpcd; the page polls status.
	return { ok: true, job: job_view(cfg, job) };
};

export function daemon(cfg) {
	if (!cfg.auto) return;
	let first = +(env('EASYWRT_UPDATE_FIRST', FIRST_DELAY));
	let interval = +(env('EASYWRT_UPDATE_INTERVAL', INTERVAL));
	let retry = +(env('EASYWRT_UPDATE_RETRY', RETRY));
	if (first > 0) sleep(first * 1000);
	while (true) {
		cfg = config();
		if (!cfg.auto) return;
		let v = run_check(cfg);
		let wait = v.status == 'error' ? retry : interval;
		sleep(wait * 1000);
	}
};
