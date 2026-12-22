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

const VERSION_RE = /^([0-9]{1,5})\.([0-9]{1,5})\.([0-9]{1,5})-r([0-9]{1,5})$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const JOB_RE = /^[a-z0-9-]{1,64}$/;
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
	if (type(doc.changelog) != 'string' || length(doc.changelog) > MAX_META) return null;
	return { schema: SCHEMA, latest: doc.latest, releases, changelog: doc.changelog };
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
	return {
		auto: autoRaw !== '0' && autoRaw !== 'false',
		base: slash(env('EASYWRT_UPDATE_BASE', u.base || DEFAULT_BASE)),
		pkg_base: slash(env('EASYWRT_UPDATE_PKG_BASE', u.pkg_base || DEFAULT_PKG_BASE)),
		release_base: slash(env('EASYWRT_UPDATE_RELEASE_BASE', u.release_base || DEFAULT_RELEASE_BASE)),
		pubkey: env('EASYWRT_UPDATE_PUBKEY', u.pubkey || DEFAULT_PUBKEY),
		state: env('EASYWRT_UPDATE_STATE', u.state || DEFAULT_STATE),
		dir: env('EASYWRT_UPDATE_DIR', u.dir || DEFAULT_DIR),
		root: env('EASYWRT_UPDATE_ROOT', u.root || ''),
		health_s: +(env('EASYWRT_UPDATE_HEALTH_S', u.health_s || HEALTH_S)) || HEALTH_S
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

export function installed_version(cfg) {
	let r = sh(`${env('EASYWRT_UPDATE_PMC', '/usr/libexec/package-manager-call')} list-installed 2>/dev/null`);
	let txt = trim(r.out);
	if (substr(txt, 0, 1) == '[') {
		try {
			let list = json(txt);
			for (let x in list)
				if (type(x) == 'object' && x.name == PKG_NAME && x.version) return trim(x.version);
		} catch (e) {}
	}
	let pkg = false, ver = null;
	for (let line in split(r.out, '\n')) {
		if (match(line, /^Package:\s*luci-theme-easywrt\s*$/)) { pkg = true; ver = null; continue; }
		if (pkg && match(line, /^\s*$/)) { if (ver) return ver; pkg = false; }
		else if (pkg) {
			let v = match(line, /^Version:\s*(\S+)/);
			if (v) ver = trim(v[1]);
		}
	}
	if (pkg && ver) return ver;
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

export function package_kind(cfg) {
	if (fs.access('/usr/bin/apk')) {
		let q = sh('apk info -e luci-base >/dev/null 2>&1');
		if (q.rc == 0) return 'apk';
	}
	if (fs.access('/bin/opkg') || fs.access('/usr/bin/opkg')) return 'ipk';
	return fs.access('/usr/bin/apk') ? 'apk' : null;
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

export function job_path(cfg) { return cfg.dir + '/job.json'; };

export function read_job(cfg) {
	try {
		let j = json(fs.readfile(job_path(cfg)) ?? '');
		return type(j) == 'object' ? j : null;
	} catch (e) { return null; }
};

export function write_job(cfg, job) {
	if (!ensure_dir(cfg.dir)) return false;
	return write_atomic(job_path(cfg), sprintf('%J\n', job), 0o600);
};

function pid_alive(p) {
	return p > 0 && !!fs.stat('/proc/' + p + '/stat');
}

export function job_view(cfg, job) {
	if (type(job) != 'object') return null;
	let v = {
		id: job.id, done: job.done === true, ok: job.ok === true ? true : (job.ok === false ? false : null),
		from: job.from, to: job.to, t0: job.t0, t1: job.t1, error: job.error, reason: job.reason,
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

export function view(cfg) {
	let current = installed_version(cfg);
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
	let why = null;
	if (!parse_version(current)) why = 'current';
	else if (!keyOk) why = 'no_key';
	else if (job && !job.done) why = 'running';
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
		latest: old.latest, changelog: old.changelog, available: old.available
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
		latest: doc.latest, changelog: doc.changelog, available: keys(doc.releases)
	};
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

function install_file(kind, file, downgrade) {
	let cmd = kind == 'apk'
		? `apk --no-network add --force-non-repository --allow-untrusted ${shq(file)}`
		: `opkg ${downgrade ? '--force-downgrade ' : ''}install ${shq(file)}`;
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
	write_job(cfg, job);
}

export function run_job(cfg, id) {
	let job = read_job(cfg);
	if (!job || job.id != id || !match(id ?? '', JOB_RE)) return;
	let p = pid();
	job.pid = +p;
	job.started = time();
	if (!write_job(cfg, job)) return;
	let stage = cfg.dir + '/stage-' + id;
	let cleaned = false;
	let tidy = () => { if (!cleaned) { cleaned = true; cleanup_stage(stage); } };
	let log = [];

	try {
		if (!ensure_dir(cfg.dir) || !ensure_dir(stage)) {
			set_step(job, 'metadata', 'failed', 'Could not create the update workspace.');
			finish_job(cfg, job, false, 'metadata', 'Could not create the update workspace.');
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
		write_job(cfg, job);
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
		write_job(cfg, job);

		// 2. stage verified current and new packages
		set_step(job, 'stage', 'running');
		write_job(cfg, job);
		let oldEntry = doc.releases[job.from][kind];
		let newEntry = doc.releases[job.to][kind];
		let oldFile = stage + '/current.' + (kind == 'apk' ? 'apk' : 'ipk');
		let newFile = stage + '/new.' + (kind == 'apk' ? 'apk' : 'ipk');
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
		set_step(job, 'stage', 'ok');
		write_job(cfg, job);

		// 3. install new package
		set_step(job, 'install', 'running');
		write_job(cfg, job);
		let inst = install_file(kind, newFile);
		if (inst.out != '') log = tail_lines(inst.out, 15);
		set_step(job, 'install', inst.ok ? 'ok' : 'failed', inst.ok ? null : 'The package manager could not install the new version.');
		write_job(cfg, job);

		// 4. health
		let health = { ok: false, why: inst.ok ? 'not checked' : 'install failed' };
		if (inst.ok) {
			set_step(job, 'health', 'running');
			write_job(cfg, job);
			health = healthy(cfg, job.to);
			set_step(job, 'health', health.ok ? 'ok' : 'failed',
				health.ok ? null : 'The new version did not answer the health check.');
			write_job(cfg, job);
		}
		else {
			set_step(job, 'health', 'failed', 'The install did not finish.');
			write_job(cfg, job);
		}
		if (inst.ok && health.ok) {
			finish_job(cfg, job, true, null, null, { tail: log });
			tidy();
			return;
		}

		// 5. rollback
		add_step(job, 'rollback', 'Restore ' + job.from);
		set_step(job, 'rollback', 'running');
		write_job(cfg, job);
		let current = installed_version(cfg);
		let restored = false;
		if (current == job.from && healthy(cfg, job.from).ok) {
			set_step(job, 'rollback', 'ok', 'The current version is still running.');
			restored = false;
			finish_job(cfg, job, false, inst.ok ? 'health' : 'install',
				inst.ok ? 'The new version did not answer the health check.' : 'The package manager could not install the new version.',
				{ rolled_back: false, unchanged: true, tail: log });
			tidy();
			return;
		}
		let back = install_file(kind, oldFile, true);
		if (back.out != '') log = tail_lines(back.out, 15);
		let backHealth = back.ok ? healthy(cfg, job.from) : { ok: false };
		restored = back.ok && backHealth.ok;
		set_step(job, 'rollback', restored ? 'ok' : 'failed',
			restored ? null : `Could not restore ${job.from}.`);
		write_job(cfg, job);
		finish_job(cfg, job, false, restored ? (inst.ok ? 'health' : 'install') : 'rollback_failed',
			restored ? (inst.ok ? 'The new version did not answer the health check.' : 'The package manager could not install the new version.')
				: `Could not restore ${job.from}.`,
			{ rolled_back: restored, tail: log });
		tidy();
	} catch (e) {
		finish_job(cfg, job, false, 'internal', 'The update job stopped unexpectedly.');
		tidy();
	}
};

export function start_job(cfg) {
	let v = view(cfg);
	if (!v.can_install) return { ok: false, error: v.why, job: v.job };
	let tag = '';
	try { tag = substr(trim(fs.readfile('/proc/sys/kernel/random/uuid') ?? ''), 0, 8); } catch (e) {}
	let id = 'u' + time() + '-' + pid() + (tag !== '' ? '-' + tag : '');
	let job = {
		schema: SCHEMA, id, from: v.current, to: v.latest, t0: time(), done: false, ok: null,
		pid: null, steps: [
			{ id: 'metadata', text: 'Download and verify signed release metadata', status: 'pending' },
			{ id: 'stage', text: `Download and verify ${v.current} and ${v.latest} packages`, status: 'pending' },
			{ id: 'install', text: `Install ${v.latest}`, status: 'pending' },
			{ id: 'health', text: 'Check EasyWRT health', status: 'pending' }
		]
	};
	if (!write_job(cfg, job)) return { ok: false, error: 'storage', job: null };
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
