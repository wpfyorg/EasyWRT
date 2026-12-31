// SPDX-License-Identifier: GPL-2.0-only
// cortex.admins: 3-role RBAC administrator account & session management.
//
// Passwords are hashed and verified in-memory via native luci.core (crypt /
// getspnam). Plaintext passwords are never passed on a command line, written
// to UCI configs, or logged. All mutations validate caller identity from the
// server-side ubus session and enforce anti-lockout invariants.
'use strict';

import * as fs from 'fs';

const ADMINS_CONF = 'easywrt-admins';
const RPCD_CONF = 'rpcd';
const DROPBEAR_CONF = 'dropbear';
const ADMINS_PATH = '/etc/config/easywrt-admins';
const RPCD_PATH = '/etc/config/rpcd';
const AUTHORIZED_KEYS_PATH = '/etc/dropbear/authorized_keys';

export const MIN_PASSWORD_LEN = 8;
export const MAX_PASSWORD_LEN = 128;
export const MIN_TIMEOUT = 300;
export const MAX_TIMEOUT = 86400;
export const DEFAULT_TIMEOUT = 3600;
export const MAX_SSH_KEY_BLOB = 16384;
export const MAX_SSH_KEY_LINE = 4200;
export const MAX_SSH_COMMENT_LEN = 128;
export const STEP_UP_MAX_FAILURES = 5;
export const STEP_UP_LOCK_SECONDS = 30;
const STEP_UP_STATE_PATH = '/var/run/easywrt-admins-stepup.json';
const STEP_UP_STATE_MAX = 8192;

// Monotonic second until which an SSH change counts as running. It expires, so
// a lost reload callback cannot block SSH changes until rpcd restarts.
const SSH_CHANGE_MAX_SECONDS = 40;
let ssh_change_until = 0;

function ssh_change_running() {
	return clock(true)[0] < ssh_change_until;
}

export const SSH_KEY_TYPES = {
	'ssh-ed25519': true,
	'ssh-rsa': true,
	'ecdsa-sha2-nistp256': true,
	'ecdsa-sha2-nistp384': true,
	'ecdsa-sha2-nistp521': true,
	'sk-ssh-ed25519@openssh.com': true,
	'sk-ecdsa-sha2-nistp256@openssh.com': true
};

const ZERO_SID = '00000000000000000000000000000000';
const SALT_ALPHABET = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

const RESERVED_USERS = {
	nobody: true,
	daemon: true,
	bin: true,
	sys: true,
	adm: true,
	ubus: true,
	network: true,
	dnsmasq: true,
	ftp: true,
	'www-data': true
};

export const ROLE_RANK = {
	viewer: 1,
	network_admin: 2,
	admin: 3
};

export const ROLE_LABELS = {
	admin: 'Administrator',
	network_admin: 'Network Admin',
	viewer: 'Viewer'
};

export const ROLE_ACLS = {
	admin: {
		read: [ '*' ],
		write: [ '*' ]
	},
	network_admin: {
		read: [
			'easywrt-self',
			'easywrt-monitoring',
			'easywrt-network',
			'easywrt-wifi',
			'easywrt-vpn',
			'easywrt-sqm',
			'easywrt-aps',
			'easywrt-profiles',
			'easywrt-protection',
			'easywrt-timeline',
			'easywrt-activity',
			'easywrt-analytics',
			'easywrt-history',
			'easywrt-traffic',
			'easywrt-notify',
			'cortex-chanai',
			'cortex-clientid',
			'cortex-latency',
			'cortex-multiwan',
			'cortex-speedtest',
			'luci-base'
		],
		write: [
			'easywrt-self',
			'easywrt-network',
			'easywrt-wifi',
			'easywrt-vpn',
			'easywrt-sqm',
			'easywrt-aps',
			'easywrt-profiles',
			'easywrt-protection',
			'easywrt-activity',
			'easywrt-notify',
			'cortex-chanai',
			'cortex-clientid',
			'cortex-latency',
			'cortex-multiwan',
			'cortex-speedtest'
		]
	},
	viewer: {
		read: [
			'easywrt-self',
			'easywrt-monitoring',
			'easywrt-timeline',
			'easywrt-history',
			'easywrt-traffic',
			'cortex-clientid',
			'cortex-latency',
			'cortex-multiwan',
			'cortex-speedtest',
			'luci-base'
		],
		write: [ 'easywrt-self' ]
	}
};

// ---- Pure ucode SHA-256 for opaque session references ----

const SHA256_K = [
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];

function rotr32(x, n) {
	let v = x & 0xffffffff;
	return ((v >> n) | ((v << (32 - n)) & 0xffffffff)) & 0xffffffff;
}

function sha256_words(msg) {
	let s = type(msg) == 'string' ? msg : '';
	let len = length(s);
	let bytes = [];
	for (let i = 0; i < len; i++)
		push(bytes, ord(s, i) & 0xff);
	push(bytes, 0x80);
	while ((length(bytes) % 64) != 56)
		push(bytes, 0);
	let bit_lo = (len * 8) & 0xffffffff;
	let bit_hi = int((len * 8) / 4294967296) & 0xffffffff;
	for (let sh = 24; sh >= 0; sh -= 8) push(bytes, (bit_hi >> sh) & 0xff);
	for (let sh = 24; sh >= 0; sh -= 8) push(bytes, (bit_lo >> sh) & 0xff);

	let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
	let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
	let w = [];

	for (let off = 0; off < length(bytes); off += 64) {
		for (let i = 0; i < 16; i++) {
			let j = off + i * 4;
			w[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) & 0xffffffff;
		}
		for (let i = 16; i < 64; i++) {
			let s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ ((w[i - 15] & 0xffffffff) >> 3);
			let s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ ((w[i - 2] & 0xffffffff) >> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & 0xffffffff;
		}
		let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
		for (let i = 0; i < 64; i++) {
			let S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
			let ch = (e & f) ^ ((~e & 0xffffffff) & g);
			let t1 = (h + S1 + ch + SHA256_K[i] + w[i]) & 0xffffffff;
			let S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
			let maj = (a & b) ^ (a & c) ^ (b & c);
			let t2 = (S0 + maj) & 0xffffffff;
			h = g; g = f; f = e; e = (d + t1) & 0xffffffff;
			d = c; c = b; b = a; a = (t1 + t2) & 0xffffffff;
		}
		h0 = (h0 + a) & 0xffffffff; h1 = (h1 + b) & 0xffffffff;
		h2 = (h2 + c) & 0xffffffff; h3 = (h3 + d) & 0xffffffff;
		h4 = (h4 + e) & 0xffffffff; h5 = (h5 + f) & 0xffffffff;
		h6 = (h6 + g) & 0xffffffff; h7 = (h7 + h) & 0xffffffff;
	}
	return [ h0, h1, h2, h3, h4, h5, h6, h7 ];
}

export function sha256_hex(msg) {
	let h = sha256_words(msg);
	return sprintf('%08x%08x%08x%08x%08x%08x%08x%08x', h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
};

export function sha256_raw(msg) {
	let h = sha256_words(msg);
	let out = '';
	for (let i = 0; i < 8; i++) {
		let w = h[i];
		out += chr((w >> 24) & 0xff) + chr((w >> 16) & 0xff) + chr((w >> 8) & 0xff) + chr(w & 0xff);
	}
	return out;
};

export function ssh_fingerprint(blob) {
	if (type(blob) != 'string' || !length(blob))
		return '';
	return 'SHA256:' + replace(b64enc(sha256_raw(blob)), /=+$/, '');
};

export function make_session_ref(sid) {
	if (type(sid) != 'string' || !length(sid))
		return '';
	return 's_' + substr(sha256_hex('easywrt-session-ref:' + sid), 0, 16);
};

// ---- Constant-time comparison & validators ----

export function ct_equal(a, b) {
	if (type(a) != 'string' || type(b) != 'string')
		return false;
	let la = length(a), lb = length(b);
	if (la == 0)
		return false;
	let diff = la ^ lb;
	for (let i = 0; i < la; i++) {
		let ca = ord(a, i);
		let cb = i < lb ? ord(b, i) : 0;
		diff |= (ca ^ cb);
	}
	return diff === 0;
};

function has_forbidden_ctrl(s) {
	for (let i = 0; i < length(s); i++) {
		let c = ord(s, i);
		if (c === 0 || c === 10 || c === 13)
			return true;
	}
	return false;
}

function has_any_ctrl(s) {
	for (let i = 0; i < length(s); i++) {
		let c = ord(s, i);
		if (c < 0x20 || c === 0x7f)
			return true;
	}
	return false;
}

export function clean_ssh_comment(val) {
	if (type(val) != 'string')
		return '';
	let out = '';
	for (let i = 0; i < length(val); i++) {
		let c = ord(val, i);
		if (c < 0x20 || c > 0x7e)
			continue;
		out += substr(val, i, 1);
		if (length(out) >= MAX_SSH_COMMENT_LEN)
			break;
	}
	return trim(out);
};

export function validate_ssh_fingerprint(val) {
	if (type(val) != 'string' || !length(val) || has_any_ctrl(val))
		return { ok: false, error: 'invalid_fingerprint' };
	let m = match(val, /^SHA256:[A-Za-z0-9+\/]{43}$/);
	if (!m || m[0] != val)
		return { ok: false, error: 'invalid_fingerprint' };
	return { ok: true, value: val };
};

function ssh_wire_string(blob, pos) {
	if (pos + 4 > length(blob))
		return null;
	let n = (ord(blob, pos) << 24) | (ord(blob, pos + 1) << 16) | (ord(blob, pos + 2) << 8) | ord(blob, pos + 3);
	if (n > length(blob) - pos - 4)
		return null;
	return { value: substr(blob, pos + 4, n), next: pos + 4 + n };
}

function ssh_mpint_ok(s, exponent) {
	if (type(s) != 'string' || !length(s))
		return false;
	let first = ord(s, 0);
	if (first & 0x80)
		return false;
	if (length(s) > 1 && first == 0 && !(ord(s, 1) & 0x80))
		return false;
	let nonzero = false;
	for (let i = 0; i < length(s); i++) {
		if (ord(s, i) != 0) {
			nonzero = true;
			break;
		}
	}
	if (!nonzero)
		return false;
	if (exponent) {
		if (length(s) == 1 && ord(s, 0) <= 1)
			return false;
		if ((ord(s, length(s) - 1) & 1) == 0)
			return false;
	}
	return true;
}

function ssh_point_ok(point, coord_len) {
	if (type(point) != 'string' || length(point) != 1 + 2 * coord_len || ord(point, 0) != 4)
		return false;
	let nonzero = false;
	for (let i = 1; i < length(point); i++) {
		if (ord(point, i) != 0) {
			nonzero = true;
			break;
		}
	}
	return nonzero;
}

function ssh_key_blob_ok(key_type, blob) {
	let r = ssh_wire_string(blob, 0);
	if (!r || r.value != key_type)
		return false;
	let pos = r.next;
	if (key_type == 'ssh-ed25519') {
		let key = ssh_wire_string(blob, pos);
		return !!(key && length(key.value) == 32 && key.next == length(blob));
	}
	if (key_type == 'ssh-rsa') {
		let e = ssh_wire_string(blob, pos);
		if (!e || !ssh_mpint_ok(e.value, true))
			return false;
		let n = ssh_wire_string(blob, e.next);
		return !!(n && ssh_mpint_ok(n.value, false) && (ord(n.value, length(n.value) - 1) & 1) && n.next == length(blob));
	}
	if (match(key_type, /^ecdsa-sha2-nistp(256|384|521)$/)) {
		let curve = match(key_type, /^ecdsa-sha2-(nistp(256|384|521))$/)[1];
		let coord = curve == 'nistp256' ? 32 : (curve == 'nistp384' ? 48 : 66);
		let c = ssh_wire_string(blob, pos);
		if (!c || c.value != curve)
			return false;
		let q = ssh_wire_string(blob, c.next);
		return !!(q && ssh_point_ok(q.value, coord) && q.next == length(blob));
	}
	if (key_type == 'sk-ssh-ed25519@openssh.com') {
		let key = ssh_wire_string(blob, pos);
		if (!key || length(key.value) != 32)
			return false;
		let app = ssh_wire_string(blob, key.next);
		return !!(app && length(app.value) > 0 && length(app.value) <= 256 && app.next == length(blob));
	}
	if (key_type == 'sk-ecdsa-sha2-nistp256@openssh.com') {
		let c = ssh_wire_string(blob, pos);
		if (!c || c.value != 'nistp256')
			return false;
		let q = ssh_wire_string(blob, c.next);
		if (!q || !ssh_point_ok(q.value, 32))
			return false;
		let app = ssh_wire_string(blob, q.next);
		return !!(app && length(app.value) > 0 && length(app.value) <= 256 && app.next == length(blob));
	}
	return false;
}

export function parse_ssh_public_key(raw_line, comment_override) {
	if (type(raw_line) != 'string' || !length(raw_line) || has_any_ctrl(raw_line))
		return { ok: false, error: 'invalid_ssh_key' };
	if (length(raw_line) >= MAX_SSH_KEY_LINE)
		return { ok: false, error: 'invalid_ssh_key' };
	let s = trim(raw_line);
	if (!length(s))
		return { ok: false, error: 'invalid_ssh_key' };
	let m = match(s, /^([^ ]+) +([^ ]+)( +(.*))?$/);
	if (!m || m[0] != s)
		return { ok: false, error: 'invalid_ssh_key' };
	let key_type = m[1];
	let blob_b64 = m[2];
	let inline_comment = m[4] ?? '';

	if (!SSH_KEY_TYPES[key_type])
		return { ok: false, error: 'invalid_ssh_key' };

	let blen = length(blob_b64);
	if (blen < 20 || blen > 21848 || (blen % 4) != 0)
		return { ok: false, error: 'invalid_ssh_key' };
	let bm = match(blob_b64, /^[A-Za-z0-9+\/]+={0,2}$/);
	if (!bm || bm[0] != blob_b64)
		return { ok: false, error: 'invalid_ssh_key' };

	let blob = b64dec(blob_b64);
	if (type(blob) != 'string' || length(blob) < 24 || length(blob) > MAX_SSH_KEY_BLOB)
		return { ok: false, error: 'invalid_ssh_key' };
	if (b64enc(blob) != blob_b64)
		return { ok: false, error: 'invalid_ssh_key' };
	if (!ssh_key_blob_ok(key_type, blob))
		return { ok: false, error: 'invalid_ssh_key' };

	let comment = (type(comment_override) == 'string' && length(trim(comment_override)))
		? clean_ssh_comment(comment_override)
		: clean_ssh_comment(inline_comment);
	let fp = ssh_fingerprint(blob);
	let line = length(comment) ? (key_type + ' ' + blob_b64 + ' ' + comment) : (key_type + ' ' + blob_b64);
	if (length(line) >= MAX_SSH_KEY_LINE)
		return { ok: false, error: 'invalid_ssh_key' };
	return {
		ok: true,
		type: key_type,
		blob_b64: blob_b64,
		comment: comment,
		fingerprint: fp,
		line: line
	};
};

export function validate_username(val, allow_root) {
	if (type(val) != 'string' || !length(val) || has_forbidden_ctrl(val))
		return { ok: false, error: 'invalid_username' };
	if (val == 'root')
		return allow_root ? { ok: true, value: 'root' } : { ok: false, error: 'reserved_username' };
	let m = match(val, /^[a-z][a-z0-9_-]{1,31}$/);
	if (!m || m[0] != val)
		return { ok: false, error: 'invalid_username' };
	if (RESERVED_USERS[val])
		return { ok: false, error: 'reserved_username' };
	return { ok: true, value: val };
};

export function validate_password(val) {
	if (type(val) != 'string' || has_forbidden_ctrl(val))
		return { ok: false, error: 'invalid_password' };
	let len = length(val);
	if (len < MIN_PASSWORD_LEN)
		return { ok: false, error: 'password_too_short' };
	if (len > MAX_PASSWORD_LEN)
		return { ok: false, error: 'password_too_long' };
	return { ok: true, value: val };
};

export function validate_role(val) {
	if (type(val) != 'string' || !ROLE_ACLS[val])
		return { ok: false, error: 'invalid_role' };
	return { ok: true, value: val };
};

export function validate_timeout(val) {
	let n = null;
	if (type(val) == 'int') {
		n = val;
	} else if (type(val) == 'string' && !has_forbidden_ctrl(val)) {
		let m = match(val, /^[0-9]+$/);
		if (m && m[0] == val)
			n = +val;
	}
	if (n == null || n < MIN_TIMEOUT || n > MAX_TIMEOUT)
		return { ok: false, error: 'invalid_timeout' };
	return { ok: true, value: n };
};

export function clean_display_name(val) {
	if (type(val) != 'string')
		return '';
	let out = '';
	for (let i = 0; i < length(val); i++) {
		let c = ord(val, i);
		if (c < 0x20 || c === 0x7f)
			continue;
		out += substr(val, i, 1);
		if (length(out) >= 64)
			break;
	}
	return trim(out);
};

// ---- Default runtime dependencies (injectable for host tests) ----

function load_luci_core() {
	try { return require('luci.core'); } catch (e) { return null; }
}

function default_urandom(n) {
	let f = fs.open('/dev/urandom', 'r');
	if (!f) return null;
	let data = f.read(n);
	f.close();
	return (type(data) == 'string' && length(data) == n) ? data : null;
}

function default_chmod_config(path) {
	if (!fs.access(path))
		return;
	if (type(fs.chmod) == 'function') {
		fs.chmod(path, 0o600);
	} else {
		system([ '/bin/chmod', '600', path ]);
	}
}

function default_set_system_password(user, password) {
	let v = validate_username(user, true);
	if (!v.ok) return false;
	if (!validate_password(password).ok) return false;
	let bin = fs.access('/usr/bin/passwd', 'x') ? '/usr/bin/passwd' :
		fs.access('/bin/passwd', 'x') ? '/bin/passwd' : null;
	if (!bin) return false;
	let p = fs.popen(bin + ' ' + v.value + ' >/dev/null 2>&1', 'w');
	if (!p) return false;
	let payload = password + '\n' + password + '\n';
	let wrote = p.write(payload);
	let rc = p.close();
	return wrote == length(payload) && rc === 0;
}

function default_reload_rpcd() {
	if (fs.access('/etc/init.d/rpcd', 'x'))
		system('/etc/init.d/rpcd reload >/dev/null 2>&1 </dev/null');
}

function default_dropbear_installed() {
	return !!(fs.access('/etc/init.d/dropbear', 'x') || fs.access('/usr/sbin/dropbear', 'x'));
}

function default_reload_dropbear() {
	if (!fs.access('/etc/init.d/dropbear', 'x'))
		return false;
	return system([ '/bin/sh', '-c', 'exec /etc/init.d/dropbear reload >/dev/null 2>&1 </dev/null' ], 10000) == 0;
}

function clean_audit_message(val) {
	if (type(val) != 'string')
		return '';
	let out = '';
	for (let i = 0; i < length(val); i++) {
		let c = ord(val, i);
		if (c < 0x20 || c === 0x7f)
			continue;
		out += substr(val, i, 1);
		if (length(out) >= 256)
			break;
	}
	return trim(out);
};

function default_audit(msg) {
	let clean = clean_audit_message(msg);
	if (!length(clean)) return;
	let bin = fs.access('/usr/bin/logger', 'x') ? '/usr/bin/logger' :
		fs.access('/bin/logger', 'x') ? '/bin/logger' : null;
	if (bin)
		system([ bin, '-t', 'easywrt-admins', clean ]);
}

function detect_dropbear_key_types(path) {
	let raw = null;
	try {
		raw = fs.readfile(path);
	} catch (e) {
		return {};
	}
	if (type(raw) != 'string' || !length(raw))
		return {};
	let out = {};
	for (let t in SSH_KEY_TYPES)
		if (index(raw, t) >= 0)
			out[t] = true;
	return out;
}

function resolve_deps(overrides) {
	let lc = null;
	let d = overrides ?? {};
	let audit_fn = d.audit_log ?? d.audit ?? default_audit;
	let ubus_call = d.ubus_call ?? ((obj, method, params) => {
		let u = require('ubus').connect();
		if (!u) return null;
		let res = u.call(obj, method, params ?? {});
		u.disconnect();
		return res;
	});
	let interface_status = d.interface_status ?? ((name) => {
		let res = ubus_call('network.interface', 'dump', {});
		if (type(res) != 'object' || res == null)
			return null;
		let list = res.interface;
		if (type(list) == 'array') {
			for (let st in list)
				if (type(st) == 'object' && st != null && st.interface == name)
					return st;
		}
		let st = res[name];
		if (type(st) != 'object' || st == null)
			return null;
		return st;
	});
	return {
		cursor: d.cursor ?? (() => {
			let uci = require('uci');
			return uci.cursor();
		}),
		crypt: d.crypt ?? ((pw, salt) => {
			lc ??= load_luci_core();
			return lc?.crypt ? lc.crypt(pw, salt) : null;
		}),
		getspnam: d.getspnam ?? ((user) => {
			lc ??= load_luci_core();
			return lc?.getspnam ? lc.getspnam(user) : null;
		}),
		urandom: d.urandom ?? default_urandom,
		ubus_call: ubus_call,
		interface_status: interface_status,
		set_system_password: d.set_system_password ?? default_set_system_password,
		reload_rpcd: d.reload_rpcd ?? default_reload_rpcd,
		reload_dropbear: d.reload_dropbear ?? default_reload_dropbear,
		reload_dropbear_async: d.reload_dropbear_async ?? null,
		ssh_reload_timeout: d.ssh_reload_timeout ?? null,
		dropbear_key_types: (() => {
			let spec = d.dropbear_key_types;
			let read;
			if (type(spec) == 'function')
				read = spec;
			else if (type(spec) == 'object' && spec != null)
				read = () => spec;
			else
				read = () => detect_dropbear_key_types(d.dropbear_path ?? '/usr/sbin/dropbear');
			let loaded = false;
			let cached = {};
			return () => {
				if (loaded)
					return cached;
				loaded = true;
				try {
					let v = read();
					cached = (type(v) == 'object' && v != null) ? v : {};
				} catch (e) {
					cached = {};
				}
				return cached;
			};
		})(),
		authorized_keys_path: d.authorized_keys_path ?? AUTHORIZED_KEYS_PATH,
		authorized_keys_uid: d.authorized_keys_uid ?? 0,
		dropbear_installed: type(d.dropbear_installed) == 'function'
			? d.dropbear_installed
			: (d.dropbear_installed != null ? (() => !!d.dropbear_installed) : default_dropbear_installed),
		chmod_config: d.chmod_config ?? default_chmod_config,
		audit: (msg) => {
			let clean = clean_audit_message(msg);
			if (length(clean)) audit_fn(clean);
		},
		// Names the user whose sessions the caller must list again after the write.
		after_revoke: d.after_revoke ?? ((target) => null),
		defer_audit: d.defer_audit ?? null,
		step_up_path: d.step_up_path ?? STEP_UP_STATE_PATH,
		now: d.now ?? (() => time())
	};
}

// ---- Password hashing & verification ----

export function make_salt(overrides) {
	let d = resolve_deps(overrides);
	let raw = d.urandom(16);
	if (type(raw) != 'string' || length(raw) < 16)
		return null;
	let out = '';
	for (let i = 0; i < 16; i++) {
		let idx = ord(raw, i) & 63;
		out += substr(SALT_ALPHABET, idx, 1);
	}
	return out;
};

export function hash_password(password, overrides) {
	let v = validate_password(password);
	if (!v.ok) return null;
	let d = resolve_deps(overrides);
	let salt = make_salt(d);
	if (!salt) return null;
	let h = d.crypt(password, '$6$' + salt + '$');
	if (type(h) != 'string' || substr(h, 0, 3) != '$6$' || length(h) < 40)
		return null;
	return h;
};

function section_list(login) {
	if (type(login) == 'array')
		return login;
	if (type(login) == 'object' && login != null)
		return [ login ];
	return [];
}

function logins_for(state, username) {
	let secs = state?.login_sections?.[username];
	if (type(secs) == 'array' && length(secs))
		return secs;
	let one = state?.logins?.[username];
	return one ? [ one ] : [];
}

export function verify_password(username, candidate, rpcd_login, meta, overrides) {
	if (type(candidate) != 'string' || !length(candidate) || has_forbidden_ctrl(candidate))
		return false;
	if (meta?.disabled === true || meta?.disabled == '1')
		return false;
	let d = resolve_deps(overrides);
	let secs = section_list(rpcd_login);
	if (!length(secs) && username == 'root')
		secs = [ {} ];
	for (let sec in secs) {
		let stored = sec?.password;
		if (stored == null && username == 'root')
			stored = '$p$root';
		if (type(stored) != 'string' || !length(stored))
			continue;
		if (stored == '!' || stored == '*' || stored == 'x' || substr(stored, 0, 1) == '!')
			continue;
		if (substr(stored, 0, 3) == '$p$') {
			let shadow_user = substr(stored, 3);
			if (!validate_username(shadow_user, true).ok)
				continue;
			let sp = d.getspnam(shadow_user);
			let pwdp = sp?.pwdp;
			if (type(pwdp) != 'string' || !length(pwdp) || pwdp == '!' || pwdp == '*' || substr(pwdp, 0, 1) == '!')
				continue;
			let calc = d.crypt(candidate, pwdp);
			if (type(calc) == 'string' && ct_equal(calc, pwdp))
				return true;
			continue;
		}
		if (substr(stored, 0, 1) != '$')
			continue;
		let calc = d.crypt(candidate, stored);
		if (type(calc) == 'string' && ct_equal(calc, stored))
			return true;
	}
	return false;
};

// ---- Config & state readers ----

function as_list(v) {
	if (type(v) == 'array') return v;
	if (type(v) == 'string' && length(v)) return [ v ];
	return [];
}

function list_contains(arr, target) {
	for (let x in arr)
		if (x == target) return true;
	return false;
}

function is_bool_true(v) {
	return v === true || v == 1 || v == '1';
}

function infer_role(username, login, meta) {
	if (username == 'root')
		return 'admin';
	let secs = section_list(login);
	for (let sec in secs) {
		if (list_contains(as_list(sec?.read), '*') && list_contains(as_list(sec?.write), '*'))
			return 'admin';
	}
	if (type(meta?.role) == 'string' && ROLE_ACLS[meta.role] && meta.role != 'admin')
		return meta.role;
	for (let sec in secs) {
		for (let x in as_list(sec?.write))
			if (x != 'easywrt-self')
				return 'network_admin';
	}
	return 'viewer';
}

function section_usable_password(username, login, meta, d) {
	if (type(login) != 'object' || login == null)
		return false;
	let disabled = username == 'root' ? (login.password == '!')
		: (is_bool_true(meta?.disabled) || login.password == '!');
	if (disabled)
		return false;
	let stored = login.password;
	if (stored == null && username == 'root')
		stored = '$p$root';
	if (type(stored) != 'string' || !length(stored))
		return false;
	if (stored == '!' || stored == '*' || stored == 'x' || substr(stored, 0, 1) == '!')
		return false;
	if (substr(stored, 0, 3) == '$p$') {
		let shadow_user = substr(stored, 3);
		if (!validate_username(shadow_user, true).ok)
			return false;
		let pwdp = d.getspnam(shadow_user)?.pwdp;
		return type(pwdp) == 'string' && length(pwdp) && pwdp != '!' && pwdp != '*' &&
			substr(pwdp, 0, 1) != '!';
	}
	return substr(stored, 0, 1) == '$';
}

function has_usable_password(username, login, meta, d) {
	for (let sec in section_list(login))
		if (section_usable_password(username, sec, meta, d))
			return true;
	return false;
}

function has_admin_access(username, login, meta, d) {
	for (let sec in section_list(login)) {
		if (!section_usable_password(username, sec, meta, d))
			continue;
		if (list_contains(as_list(sec?.read), '*') && list_contains(as_list(sec?.write), '*'))
			return true;
	}
	return false;
}

function load_state(c) {
	let logins = {};
	let login_sections = {};
	let metas = {};
	let session_timeout = DEFAULT_TIMEOUT;

	c.foreach(RPCD_CONF, 'login', (s) => {
		let u = s.username;
		if (type(u) != 'string' || !length(u))
			return;
		if (!logins[u])
			logins[u] = s;
		if (!login_sections[u])
			login_sections[u] = [];
		push(login_sections[u], s);
	});
	c.foreach(ADMINS_CONF, 'account', (s) => {
		let u = s.username;
		if (type(u) == 'string' && length(u) && !metas[u])
			metas[u] = s;
	});
	let main = c.get_all(ADMINS_CONF, 'main');
	if (main?.session_timeout != null) {
		let tv = validate_timeout(main.session_timeout);
		if (tv.ok) session_timeout = tv.value;
	}
	return { logins, login_sections, metas, session_timeout };
}

function login_section_names(state, username) {
	let out = [];
	for (let s in (state?.login_sections?.[username] ?? []))
		push(out, s['.name']);
	if (!length(out) && state?.logins?.[username]?.['.name'])
		push(out, state.logins[username]['.name']);
	return out;
}

function login_has_dollar_p_root(state, username) {
	for (let sec in logins_for(state, username))
		if (sec.password == '$p$root')
			return true;
	return false;
}

function inline_password_sections(state, username) {
	let out = [];
	for (let sec in logins_for(state, username)) {
		let pw = sec.password;
		if (type(pw) == 'string' && length(pw) && substr(pw, 0, 3) != '$p$' && substr(pw, 0, 1) == '$')
			push(out, sec['.name']);
	}
	return out;
}

function system_password_users(state, username) {
	let out = [];
	let seen = {};
	for (let sec in logins_for(state, username)) {
		let pw = sec.password;
		if (type(pw) == 'string' && substr(pw, 0, 3) == '$p$') {
			let u = substr(pw, 3);
			if (!seen[u]) { seen[u] = true; push(out, u); }
		}
	}
	if (username == 'root' && !length(out))
		push(out, 'root');
	return out;
}

function copy_section(s) {
	let copy = {};
	for (let k, v in s)
		copy[k] = type(v) == 'array' ? [ ...v ] : v;
	return copy;
}

function snapshot_config(c, cfg) {
	let out = [];
	c.foreach(cfg, null, (s) => push(out, copy_section(s)));
	return out;
}

function restore_config(c, cfg, snap) {
	let names = [];
	c.foreach(cfg, null, (s) => push(names, s['.name']));
	for (let n in names)
		c.delete(cfg, n);
	for (let s in snap) {
		let name = s['.name'];
		let stype = s['.type'] ?? 'section';
		c.set(cfg, name, stype);
		for (let k, v in s) {
			if (substr(k, 0, 1) == '.')
				continue;
			c.set(cfg, name, k, type(v) == 'array' ? [ ...v ] : v);
		}
	}
}

function commit_configs(c, cfgs, snaps) {
	let done = [];
	for (let cfg in cfgs) {
		if (!c.commit(cfg)) {
			for (let d in done) {
				c.revert(d);
				restore_config(c, d, snaps[d]);
				c.commit(d);
			}
			for (let cfg2 in cfgs) {
				if (list_contains(done, cfg2))
					continue;
				c.revert(cfg2);
				restore_config(c, cfg2, snaps[cfg2]);
			}
			return false;
		}
		push(done, cfg);
	}
	return true;
}

function build_account(username, login, meta, session_counts, current_user, default_timeout) {
	let secs = section_list(login);
	let role = infer_role(username, login, meta);
	let all_disabled = length(secs) > 0;
	for (let sec in secs) {
		if (sec.password != '!') {
			all_disabled = false;
			break;
		}
	}
	let disabled = username == 'root' ? all_disabled :
		(is_bool_true(meta?.disabled) || all_disabled);
	let timeout = default_timeout;
	let created = 0;
	if (meta?.created_at != null && match('' + meta.created_at, /^[0-9]+$/))
		created = +meta.created_at;
	return {
		username: username,
		role: role,
		role_label: ROLE_LABELS[role] ?? role,
		display_name: clean_display_name(meta?.display_name ?? ''),
		disabled: disabled,
		is_root: username == 'root',
		is_current: username == current_user,
		created_at: created,
		timeout: timeout,
		active_sessions: session_counts[username] ?? 0,
		last_admin: false
	};
}

function active_admin_count(accounts, state, d) {
	let n = 0;
	for (let a in accounts) {
		if (a.role != 'admin')
			continue;
		if (!has_admin_access(a.username, logins_for(state, a.username), state?.metas?.[a.username], d))
			continue;
		n++;
	}
	return n;
}

function is_last_admin(username, state, accounts, d) {
	if (!has_admin_access(username, logins_for(state, username), state?.metas?.[username], d))
		return false;
	return active_admin_count(accounts, state, d) <= 1;
}

function all_accounts(state, session_counts, current_user, d) {
	let seen = {};
	let names = [ 'root' ];
	seen['root'] = true;
	for (let u in keys(state.logins)) {
		if (!seen[u]) { push(names, u); seen[u] = true; }
	}
	for (let u in keys(state.metas)) {
		if (!seen[u]) { push(names, u); seen[u] = true; }
	}
	let rest = slice(names, 1);
	sort(rest);
	let ordered = [ 'root', ...rest ];
	let out = [];
	for (let u in ordered)
		push(out, build_account(u, logins_for(state, u), state.metas[u], session_counts, current_user, state.session_timeout));
	for (let a in out)
		a.last_admin = is_last_admin(a.username, state, out, d);
	return out;
}

function find_account(accounts, username) {
	for (let a in accounts)
		if (a.username == username)
			return a;
	return null;
}

// ---- Session helpers ----

function list_all_sessions(d) {
	let res = d.ubus_call('session', 'list', {});
	return type(res) == 'object' && res != null ? res : null;
}

function count_sessions_by_user(sessions_map) {
	let counts = {};
	for (let sid, sess in sessions_map) {
		if (sid == ZERO_SID || type(sess) != 'object')
			continue;
		let u = sess.data?.username;
		if (type(u) == 'string' && length(u))
			counts[u] = (counts[u] ?? 0) + 1;
	}
	return counts;
}

function resolve_caller(args, d) {
	let sid = args?.ubus_rpc_session;
	if (type(sid) != 'string' || !length(sid) || sid == ZERO_SID)
		return null;
	let got = d.ubus_call('session', 'get', { ubus_rpc_session: sid, keys: [ 'username' ] });
	let username = got?.values?.username;
	if (type(username) != 'string' || !length(username))
		return null;
	if (!validate_username(username, true).ok)
		return null;
	return { sid: sid, username: username };
}

function revoke_user_sessions(username, keep_sid, d, sessions_map) {
	let map = sessions_map ?? list_all_sessions(d);
	if (!map)
		return { ok: false, error: 'session_list_failed', revoked: 0 };
	let revoked = 0;
	let failed = 0;
	for (let sid, sess in map) {
		if (sid == ZERO_SID || type(sess) != 'object')
			continue;
		if (keep_sid && sid == keep_sid)
			continue;
		if (sess.data?.username == username) {
			let res = d.ubus_call('session', 'destroy', { ubus_rpc_session: sid });
			if (type(res) == 'object' && res != null)
				revoked++;
			else
				failed++;
		}
	}
	if (failed)
		return { ok: false, error: 'session_destroy_failed', revoked };
	return { ok: true, revoked };
}

function require_admin(args, d, c) {
	let caller = resolve_caller(args, d);
	if (!caller)
		return { ok: false, error: 'unauthenticated' };
	let state = load_state(c);
	let login = logins_for(state, caller.username);
	let meta = state.metas[caller.username];
	let acc = build_account(caller.username, login, meta, {}, caller.username, state.session_timeout);
	if (acc.role != 'admin' || acc.disabled)
		return { ok: false, error: 'forbidden' };
	return { ok: true, caller, state, account: acc, login, meta };
}

function ensure_meta_section(c, state, username) {
	let sec = state.metas[username]?.['.name'];
	if (sec) return sec;
	sec = c.add(ADMINS_CONF, 'account');
	c.set(ADMINS_CONF, sec, 'username', username);
	return sec;
}

function apply_role_acls(c, sec, role) {
	let acls = ROLE_ACLS[role];
	c.set(RPCD_CONF, sec, 'read', acls.read);
	c.set(RPCD_CONF, sec, 'write', acls.write);
}

// ---- Exported RPC operations ----

export function whoami(args, overrides) {
	let d = resolve_deps(overrides);
	let caller = resolve_caller(args, d);
	if (!caller)
		return { ok: false, error: 'unauthenticated' };
	let c = d.cursor();
	let state = load_state(c);
	let acc = build_account(caller.username, logins_for(state, caller.username), state.metas[caller.username],
		{}, caller.username, state.session_timeout);
	let sessions_map = list_all_sessions(d);
	let cur = sessions_map ? sessions_map[caller.sid] : null;
	let expires = type(cur?.expires) == 'int' ? cur.expires : null;
	return {
		ok: true,
		username: acc.username,
		role: acc.role,
		role_label: acc.role_label,
		display_name: acc.display_name,
		is_root: acc.is_root,
		session_expires: expires,
		can_manage_admins: acc.role == 'admin' && !acc.disabled
	};
};

let step_up_failures = {};

function private_step_up_file(st, max, path) {
	if (!st || st.type != 'file' || st.nlink != 1 || st.size > max ||
	    st.perm.group_read || st.perm.group_write ||
	    st.perm.other_read || st.perm.other_write)
		return false;
	if (path == STEP_UP_STATE_PATH && st.uid != 0)
		return false;
	return true;
}

function valid_step_up_entry(e) {
	return type(e) == 'object' && e != null &&
		type(e.first) == 'int' && e.first >= 0 &&
		type(e.count) == 'int' && e.count >= 0 && e.count <= 1000 &&
		type(e.locked_until) == 'int' && e.locked_until >= 0;
}

function load_step_up_state(d) {
	let path = d.step_up_path;
	try {
		let st = fs.lstat(path);
		if (!st || !private_step_up_file(st, STEP_UP_STATE_MAX, path))
			return null;
		let raw = fs.readfile(path, STEP_UP_STATE_MAX + 1);
		if (type(raw) != 'string' || !length(raw) || length(raw) > STEP_UP_STATE_MAX)
			return null;
		let obj = json(raw);
		if (type(obj) != 'object' || obj == null || type(obj) == 'array')
			return null;
		let out = {};
		for (let u, e in obj) {
			if (type(u) != 'string' || !length(u) || length(u) > 128)
				continue;
			if (!valid_step_up_entry(e))
				continue;
			out[u] = { first: e.first, count: e.count, locked_until: e.locked_until };
		}
		return out;
	} catch (e) {
		return null;
	}
}

function save_step_up_state(state, d) {
	let path = d.step_up_path;
	let data;
	try { data = sprintf('%J', state); } catch (e) { return false; }
	if (type(data) != 'string' || length(data) > STEP_UP_STATE_MAX)
		return false;
	for (let attempt = 0; attempt < 16; attempt++) {
		let tmp = path + '.tmp.' + time() + '.' + clock(true)[1] + '.' + attempt;
		try {
			let f = fs.open(tmp, 'wx', 0o600);
			if (!f) continue;
			let ok = f.write(data) == length(data);
			if (ok) f.flush();
			f.close();
			if (ok) fs.chmod(tmp, 0o600);
			let tst = fs.lstat(tmp);
			if (!ok || !private_step_up_file(tst, STEP_UP_STATE_MAX, path) || tst.size != length(data)) {
				fs.unlink(tmp);
				return false;
			}
			let cur = fs.lstat(path);
			if (cur && !private_step_up_file(cur, STEP_UP_STATE_MAX, path)) {
				fs.unlink(tmp);
				return false;
			}
			if (fs.rename(tmp, path))
				return true;
			fs.unlink(tmp);
			return false;
		} catch (e) {
			try { fs.unlink(tmp); } catch (e2) {}
			return false;
		}
	}
	return false;
}

function verify_step_up(username, candidate, login, meta, d) {
	let now = d.now();
	let failures = load_step_up_state(d);
	if (failures == null)
		failures = step_up_failures;
	else
		step_up_failures = failures;
	let st = failures[username];
	let had_st = st != null;
	if (st && st.locked_until > now)
		return { ok: false, error: 'rate_limited' };
	if (st && now - st.first > STEP_UP_LOCK_SECONDS)
		st = null;
	if (!verify_password(username, candidate, login, meta, d)) {
		if (!st)
			st = { first: now, count: 0, locked_until: 0 };
		st.count++;
		if (st.count >= STEP_UP_MAX_FAILURES)
			st.locked_until = now + STEP_UP_LOCK_SECONDS;
		failures[username] = st;
		for (let u, e in failures) {
			if (u == username || type(e) != 'object' || e == null)
				continue;
			if (e.locked_until <= now && now - e.first > STEP_UP_LOCK_SECONDS)
				delete failures[u];
		}
		step_up_failures = failures;
		save_step_up_state(failures, d);
		return { ok: false, error: 'invalid_password' };
	}
	delete failures[username];
	step_up_failures = failures;
	if (had_st)
		save_step_up_state(failures, d);
	return { ok: true };
};

export function change_my_password(args, overrides) {
	let d = resolve_deps(overrides);
	let caller = resolve_caller(args, d);
	if (!caller)
		return { ok: false, error: 'unauthenticated' };
	let pw_check = validate_password(args?.new_password);
	if (!pw_check.ok)
		return { ok: false, error: pw_check.error };
	let c = d.cursor();
	let state = load_state(c);
	let login = logins_for(state, caller.username);
	let meta = state.metas[caller.username];
	if (caller.username != 'root' && login_has_dollar_p_root(state, caller.username))
		return { ok: false, error: 'forbidden_root_reset' };
	let step = verify_step_up(caller.username, args?.current_password, login, meta, d);
	if (!step.ok)
		return { ok: false, error: step.error };

	let pre = list_all_sessions(d);
	if (!pre)
		return { ok: false, error: 'session_list_failed' };

	let sys_users = system_password_users(state, caller.username);
	let inline_secs = inline_password_sections(state, caller.username);
	let rpcd_dirty = false;
	if (length(sys_users)) {
		for (let sys_user in sys_users)
			if (sys_user == 'root' && caller.username != 'root')
				return { ok: false, error: 'forbidden_root_reset' };
		let inline_hash = null;
		if (length(inline_secs)) {
			inline_hash = hash_password(pw_check.value, d);
			if (!inline_hash)
				return { ok: false, error: 'hash_failed' };
		}
		let snaps = null;
		if (inline_hash) {
			snaps = { rpcd: snapshot_config(c, RPCD_CONF) };
			for (let sec in inline_secs)
				c.set(RPCD_CONF, sec, 'password', inline_hash);
			if (!commit_configs(c, [ RPCD_CONF ], snaps))
				return { ok: false, error: 'commit_failed' };
			rpcd_dirty = true;
		}
		for (let sys_user in sys_users) {
			if (!d.set_system_password(sys_user, pw_check.value)) {
				if (rpcd_dirty) {
					c.revert(RPCD_CONF);
					restore_config(c, RPCD_CONF, snaps.rpcd);
					c.commit(RPCD_CONF);
				}
				return { ok: false, error: 'password_update_failed' };
			}
		}
	} else {
		let rpcd_secs = login_section_names(state, caller.username);
		if (!length(rpcd_secs))
			return { ok: false, error: 'not_found' };
		let hashed = hash_password(pw_check.value, d);
		if (!hashed)
			return { ok: false, error: 'hash_failed' };
		let snaps = { rpcd: snapshot_config(c, RPCD_CONF) };
		for (let sec in rpcd_secs)
			c.set(RPCD_CONF, sec, 'password', hashed);
		if (!commit_configs(c, [ RPCD_CONF ], snaps))
			return { ok: false, error: 'commit_failed' };
		rpcd_dirty = true;
	}
	if (rpcd_dirty) {
		d.chmod_config(RPCD_PATH);
		d.reload_rpcd();
	}

	d.after_revoke({ username: caller.username, keep_sid: caller.sid });
	let pre_revoke = revoke_user_sessions(caller.username, caller.sid, d, pre);
	if (!pre_revoke.ok)
		return { ok: false, error: pre_revoke.error, revoked_sessions: pre_revoke.revoked, saved: true };
	let post = list_all_sessions(d);
	let post_revoke = post ? revoke_user_sessions(caller.username, caller.sid, d, post)
		: { ok: false, error: 'session_list_failed', revoked: 0 };
	let revoked = pre_revoke.revoked + post_revoke.revoked;
	d.audit('password_changed actor=' + caller.username + ' target=' + caller.username + ' mode=self revoked=' + revoked);
	if (!post_revoke.ok)
		return { ok: false, error: post_revoke.error, revoked_sessions: revoked, saved: true };
	return { ok: true, revoked_sessions: revoked };
};

export function list(args, overrides) {
	let d = resolve_deps(overrides);
	let c = d.cursor();
	let auth = require_admin(args, d, c);
	if (!auth.ok)
		return { ok: false, error: auth.error };
	let sessions_map = list_all_sessions(d);
	if (!sessions_map)
		return { ok: false, error: 'session_list_failed' };
	let counts = count_sessions_by_user(sessions_map);
	let accounts = all_accounts(auth.state, counts, auth.caller.username, d);
	// Without an rpcd login section root signs in with the system password.
	let login = length(auth.login) || auth.caller.username != 'root' ? auth.login : [ {} ];
	return {
		ok: true,
		accounts: accounts,
		session_timeout: auth.state.session_timeout,
		current_user: auth.caller.username,
		can_confirm: has_usable_password(auth.caller.username, login, auth.meta, d)
	};
};

export function create(args, overrides) {
	let d = resolve_deps(overrides);
	let c = d.cursor();
	let auth = require_admin(args, d, c);
	if (!auth.ok)
		return { ok: false, error: auth.error };
	let step = verify_step_up(auth.caller.username, args?.current_password, auth.login, auth.meta, d);
	if (!step.ok)
		return { ok: false, error: step.error };

	let uv = validate_username(args?.username, false);
	if (!uv.ok)
		return { ok: false, error: uv.error };
	let username = uv.value;
	if (auth.state.logins[username] || auth.state.metas[username])
		return { ok: false, error: 'user_exists' };

	let rv = validate_role(args?.role);
	if (!rv.ok)
		return { ok: false, error: rv.error };
	let pv = validate_password(args?.password);
	if (!pv.ok)
		return { ok: false, error: pv.error };
	let display = clean_display_name(args?.display_name ?? '');

	let hashed = hash_password(pv.value, d);
	if (!hashed)
		return { ok: false, error: 'hash_failed' };

	let now = d.now();
	let snaps = {
		rpcd: snapshot_config(c, RPCD_CONF),
		'easywrt-admins': snapshot_config(c, ADMINS_CONF)
	};
	let rpcd_sec = c.add(RPCD_CONF, 'login');
	c.set(RPCD_CONF, rpcd_sec, 'username', username);
	c.set(RPCD_CONF, rpcd_sec, 'password', hashed);
	apply_role_acls(c, rpcd_sec, rv.value);

	let meta_sec = c.add(ADMINS_CONF, 'account');
	c.set(ADMINS_CONF, meta_sec, 'username', username);
	c.set(ADMINS_CONF, meta_sec, 'role', rv.value);
	c.set(ADMINS_CONF, meta_sec, 'display_name', display);
	c.set(ADMINS_CONF, meta_sec, 'disabled', '0');
	c.set(ADMINS_CONF, meta_sec, 'created_at', '' + now);

	if (!commit_configs(c, [ RPCD_CONF, ADMINS_CONF ], snaps))
		return { ok: false, error: 'commit_failed' };
	d.chmod_config(RPCD_PATH);
	d.chmod_config(ADMINS_PATH);
	d.reload_rpcd();

	d.audit('account_created actor=' + auth.caller.username + ' target=' + username + ' role=' + rv.value);
	return {
		ok: true,
		account: {
			username: username,
			role: rv.value,
			role_label: ROLE_LABELS[rv.value],
			display_name: display,
			disabled: false,
			is_root: false,
			is_current: false,
			created_at: now,
			timeout: auth.state.session_timeout,
			active_sessions: 0
		}
	};
};

export function update(args, overrides) {
	let d = resolve_deps(overrides);
	let c = d.cursor();
	let auth = require_admin(args, d, c);
	if (!auth.ok)
		return { ok: false, error: auth.error };
	let step = verify_step_up(auth.caller.username, args?.current_password, auth.login, auth.meta, d);
	if (!step.ok)
		return { ok: false, error: step.error };

	let uv = validate_username(args?.username, true);
	if (!uv.ok)
		return { ok: false, error: uv.error };
	let username = uv.value;

	let accounts = all_accounts(auth.state, {}, auth.caller.username, d);
	let cur = find_account(accounts, username);
	if (!cur)
		return { ok: false, error: 'not_found' };

	let next_role = cur.role;
	if (args?.role != null && args.role !== '') {
		let rv = validate_role(args.role);
		if (!rv.ok) return { ok: false, error: rv.error };
		next_role = rv.value;
	}
	let next_disabled = cur.disabled;
	if (args?.disabled != null)
		next_disabled = is_bool_true(args.disabled);
	let next_display = type(args?.display_name) == 'string'
		? clean_display_name(args.display_name) : cur.display_name;

	if (username == 'root') {
		if (next_role != 'admin' || next_disabled)
			return { ok: false, error: 'root_immutable' };
	}
	if (username == auth.caller.username) {
		if (next_disabled)
			return { ok: false, error: 'cannot_disable_self' };
		if (next_role != 'admin')
			return { ok: false, error: 'cannot_demote_self' };
	}
	if ((next_role != 'admin' || next_disabled) && is_last_admin(username, auth.state, accounts, d))
		return { ok: false, error: 'last_admin' };

	let downgraded = (ROLE_RANK[next_role] ?? 0) < (ROLE_RANK[cur.role] ?? 0);
	let will_revoke = next_disabled || downgraded;
	let pre_sessions = null;
	if (will_revoke) {
		pre_sessions = list_all_sessions(d);
		if (!pre_sessions)
			return { ok: false, error: 'session_list_failed' };
	}

	let login = auth.state.logins[username];
	let meta = auth.state.metas[username];
	let snaps = {
		rpcd: snapshot_config(c, RPCD_CONF),
		'easywrt-admins': snapshot_config(c, ADMINS_CONF)
	};
	let meta_sec = ensure_meta_section(c, auth.state, username);
	let rpcd_dirty = false;

	if (username != 'root') {
		let rpcd_secs = login_section_names(auth.state, username);
		if (!length(rpcd_secs))
			return { ok: false, error: 'not_found' };

		if (!cur.disabled && next_disabled) {
			if (type(login.password) == 'string' && substr(login.password, 0, 1) == '$')
				c.set(ADMINS_CONF, meta_sec, 'saved_password', login.password);
			for (let sec in rpcd_secs)
				c.set(RPCD_CONF, sec, 'password', '!');
			rpcd_dirty = true;
		} else if (cur.disabled && !next_disabled) {
			let saved = meta?.saved_password;
			if (type(saved) != 'string' || substr(saved, 0, 1) != '$')
				return { ok: false, error: 'password_reset_required' };
			for (let sec in rpcd_secs)
				c.set(RPCD_CONF, sec, 'password', saved);
			c.delete(ADMINS_CONF, meta_sec, 'saved_password');
			rpcd_dirty = true;
		}

		if (next_role != cur.role) {
			for (let sec in rpcd_secs)
				apply_role_acls(c, sec, next_role);
			rpcd_dirty = true;
		}
	}

	c.set(ADMINS_CONF, meta_sec, 'role', next_role);
	c.set(ADMINS_CONF, meta_sec, 'display_name', next_display);
	c.set(ADMINS_CONF, meta_sec, 'disabled', next_disabled ? '1' : '0');

	let cfgs = rpcd_dirty ? [ RPCD_CONF, ADMINS_CONF ] : [ ADMINS_CONF ];
	if (!commit_configs(c, cfgs, snaps))
		return { ok: false, error: 'commit_failed' };
	if (rpcd_dirty) {
		d.chmod_config(RPCD_PATH);
		d.reload_rpcd();
	}
	d.chmod_config(ADMINS_PATH);

	if (will_revoke)
		d.after_revoke({ username: username, keep_sid: null });
	let revoke_result = will_revoke
		? revoke_user_sessions(username, null, d, pre_sessions)
		: { ok: true, revoked: 0 };
	let revoked = revoke_result.revoked;

	let changed = [];
	if (next_role != cur.role) push(changed, 'role');
	if (next_disabled != cur.disabled) push(changed, 'disabled');
	if (next_display != cur.display_name) push(changed, 'display_name');
	d.audit('account_updated actor=' + auth.caller.username + ' target=' + username +
		' role=' + next_role + ' disabled=' + (next_disabled ? '1' : '0') +
		' changed=' + (length(changed) ? join(',', changed) : 'none') + ' revoked=' + revoked);
	if (!revoke_result.ok)
		return { ok: false, error: revoke_result.error, revoked_sessions: revoked, saved: true };
	return {
		ok: true,
		revoked_sessions: revoked,
		account: {
			username: username,
			role: next_role,
			role_label: ROLE_LABELS[next_role],
			display_name: next_display,
			disabled: next_disabled,
			is_root: username == 'root',
			is_current: username == auth.caller.username,
			created_at: cur.created_at,
			timeout: cur.timeout,
			active_sessions: revoked > 0 ? 0 : cur.active_sessions
		}
	};
};

export function reset_password(args, overrides) {
	let d = resolve_deps(overrides);
	let c = d.cursor();
	let auth = require_admin(args, d, c);
	if (!auth.ok)
		return { ok: false, error: auth.error };
	let step = verify_step_up(auth.caller.username, args?.current_password, auth.login, auth.meta, d);
	if (!step.ok)
		return { ok: false, error: step.error };

	let uv = validate_username(args?.username, true);
	if (!uv.ok)
		return { ok: false, error: uv.error };
	let username = uv.value;

	if (username == 'root' && auth.caller.username != 'root')
		return { ok: false, error: 'forbidden_root_reset' };
	if (username != 'root' && login_has_dollar_p_root(auth.state, username))
		return { ok: false, error: 'forbidden_root_reset' };

	let pv = validate_password(args?.new_password);
	if (!pv.ok)
		return { ok: false, error: pv.error };

	let accounts = all_accounts(auth.state, {}, auth.caller.username, d);
	let cur = find_account(accounts, username);
	if (!cur)
		return { ok: false, error: 'not_found' };

	let pre_sessions = list_all_sessions(d);
	if (!pre_sessions)
		return { ok: false, error: 'session_list_failed' };

	let sys_users = system_password_users(auth.state, username);
	let inline_secs = inline_password_sections(auth.state, username);
	let rpcd_dirty = false;
	let admins_dirty = false;
	if (length(sys_users)) {
		for (let sys_user in sys_users)
			if (sys_user == 'root' && auth.caller.username != 'root')
				return { ok: false, error: 'forbidden_root_reset' };
		let inline_hash = null;
		if (length(inline_secs)) {
			inline_hash = hash_password(pv.value, d);
			if (!inline_hash)
				return { ok: false, error: 'hash_failed' };
		}
		let snaps = null;
		if (inline_hash) {
			snaps = { rpcd: snapshot_config(c, RPCD_CONF) };
			for (let sec in inline_secs)
				c.set(RPCD_CONF, sec, 'password', inline_hash);
			if (!commit_configs(c, [ RPCD_CONF ], snaps))
				return { ok: false, error: 'commit_failed' };
			rpcd_dirty = true;
		}
		for (let sys_user in sys_users) {
			if (!d.set_system_password(sys_user, pv.value)) {
				if (rpcd_dirty) {
					c.revert(RPCD_CONF);
					restore_config(c, RPCD_CONF, snaps.rpcd);
					c.commit(RPCD_CONF);
				}
				return { ok: false, error: 'password_update_failed' };
			}
		}
	} else {
		let rpcd_secs = login_section_names(auth.state, username);
		if (!length(rpcd_secs))
			return { ok: false, error: 'not_found' };
		let hashed = hash_password(pv.value, d);
		if (!hashed)
			return { ok: false, error: 'hash_failed' };
		if (cur.disabled) {
			let snaps = { 'easywrt-admins': snapshot_config(c, ADMINS_CONF) };
			let meta_sec = ensure_meta_section(c, auth.state, username);
			c.set(ADMINS_CONF, meta_sec, 'saved_password', hashed);
			if (!commit_configs(c, [ ADMINS_CONF ], snaps))
				return { ok: false, error: 'commit_failed' };
			admins_dirty = true;
		} else {
			let snaps = { rpcd: snapshot_config(c, RPCD_CONF) };
			for (let sec in rpcd_secs)
				c.set(RPCD_CONF, sec, 'password', hashed);
			if (!commit_configs(c, [ RPCD_CONF ], snaps))
				return { ok: false, error: 'commit_failed' };
			rpcd_dirty = true;
		}
	}
	if (rpcd_dirty) {
		d.chmod_config(RPCD_PATH);
		d.reload_rpcd();
	}
	if (admins_dirty)
		d.chmod_config(ADMINS_PATH);

	let keep_sid = username == auth.caller.username ? auth.caller.sid : null;
	d.after_revoke({ username: username, keep_sid: keep_sid });
	let revoke_result = revoke_user_sessions(username, keep_sid, d, pre_sessions);
	let revoked = revoke_result.revoked;
	d.audit('password_changed actor=' + auth.caller.username + ' target=' + username + ' mode=reset revoked=' + revoked);
	if (!revoke_result.ok)
		return { ok: false, error: revoke_result.error, revoked_sessions: revoked, saved: true };
	return { ok: true, revoked_sessions: revoked };
};

export function remove_account(args, overrides) {
	let d = resolve_deps(overrides);
	let c = d.cursor();
	let auth = require_admin(args, d, c);
	if (!auth.ok)
		return { ok: false, error: auth.error };
	let step = verify_step_up(auth.caller.username, args?.current_password, auth.login, auth.meta, d);
	if (!step.ok)
		return { ok: false, error: step.error };

	let uv = validate_username(args?.username, true);
	if (!uv.ok)
		return { ok: false, error: uv.error };
	let username = uv.value;

	if (username == 'root')
		return { ok: false, error: 'root_immutable' };
	if (username == auth.caller.username)
		return { ok: false, error: 'cannot_delete_self' };

	let accounts = all_accounts(auth.state, {}, auth.caller.username, d);
	let cur = find_account(accounts, username);
	if (!cur)
		return { ok: false, error: 'not_found' };
	if (is_last_admin(username, auth.state, accounts, d))
		return { ok: false, error: 'last_admin' };

	let pre_sessions = list_all_sessions(d);
	if (!pre_sessions)
		return { ok: false, error: 'session_list_failed' };

	let snaps = {
		rpcd: snapshot_config(c, RPCD_CONF),
		'easywrt-admins': snapshot_config(c, ADMINS_CONF)
	};
	let rpcd_secs = [];
	c.foreach(RPCD_CONF, 'login', (s) => {
		if (s.username == username) push(rpcd_secs, s['.name']);
	});
	for (let sec in rpcd_secs)
		c.delete(RPCD_CONF, sec);

	let meta_secs = [];
	c.foreach(ADMINS_CONF, 'account', (s) => {
		if (s.username == username) push(meta_secs, s['.name']);
	});
	for (let sec in meta_secs)
		c.delete(ADMINS_CONF, sec);

	let cfgs = [];
	if (length(rpcd_secs)) push(cfgs, RPCD_CONF);
	if (length(meta_secs)) push(cfgs, ADMINS_CONF);
	if (length(cfgs) && !commit_configs(c, cfgs, snaps))
		return { ok: false, error: 'commit_failed' };
	if (length(rpcd_secs)) {
		d.chmod_config(RPCD_PATH);
		d.reload_rpcd();
	}
	if (length(meta_secs))
		d.chmod_config(ADMINS_PATH);

	d.after_revoke({ username: username, keep_sid: null });
	let revoke_result = revoke_user_sessions(username, null, d, pre_sessions);
	let revoked = revoke_result.revoked;
	d.audit('account_deleted actor=' + auth.caller.username + ' target=' + username + ' revoked=' + revoked);
	if (!revoke_result.ok)
		return { ok: false, error: revoke_result.error, revoked_sessions: revoked, saved: true };
	return { ok: true, revoked_sessions: revoked };
};

export function sessions(args, overrides) {
	let d = resolve_deps(overrides);
	let c = d.cursor();
	let auth = require_admin(args, d, c);
	if (!auth.ok)
		return { ok: false, error: auth.error };

	let sessions_map = list_all_sessions(d);
	if (!sessions_map)
		return { ok: false, error: 'session_list_failed' };
	let out = [];
	for (let sid, sess in sessions_map) {
		if (sid == ZERO_SID || type(sess) != 'object')
			continue;
		let username = sess.data?.username;
		if (type(username) != 'string' || !length(username))
			continue;
		let role = infer_role(username, logins_for(auth.state, username), auth.state.metas[username]);
		push(out, {
			session_ref: make_session_ref(sid),
			username: username,
			role: role,
			role_label: ROLE_LABELS[role] ?? role,
			expires: type(sess.expires) == 'int' ? sess.expires : 0,
			timeout: type(sess.timeout) == 'int' ? sess.timeout : auth.state.session_timeout,
			is_current: sid == auth.caller.sid
		});
	}
	sort(out, (a, b) => (a.is_current == b.is_current ? (b.expires - a.expires) : (a.is_current ? -1 : 1)));
	return {
		ok: true,
		sessions: out,
		session_timeout: auth.state.session_timeout
	};
};

export function revoke_session(args, overrides) {
	let d = resolve_deps(overrides);
	let c = d.cursor();
	let auth = require_admin(args, d, c);
	if (!auth.ok)
		return { ok: false, error: auth.error };

	let ref = args?.session_ref;
	if (type(ref) != 'string' || has_forbidden_ctrl(ref))
		return { ok: false, error: 'invalid_session_ref' };
	let m = match(ref, /^s_[0-9a-f]{16}$/);
	if (!m || m[0] != ref)
		return { ok: false, error: 'invalid_session_ref' };

	let sessions_map = list_all_sessions(d);
	if (!sessions_map)
		return { ok: false, error: 'session_list_failed' };
	let matched_sid = null;
	let matched_user = '';
	for (let sid, sess in sessions_map) {
		if (sid == ZERO_SID || type(sess) != 'object')
			continue;
		if (ct_equal(make_session_ref(sid), ref)) {
			matched_sid = sid;
			matched_user = sess.data?.username ?? '';
			break;
		}
	}
	if (!matched_sid)
		return { ok: false, error: 'not_found' };
	if (matched_sid == auth.caller.sid && !is_bool_true(args?.allow_current))
		return { ok: false, error: 'cannot_revoke_current' };

	let destroyed = d.ubus_call('session', 'destroy', { ubus_rpc_session: matched_sid });
	let ok = type(destroyed) == 'object' && destroyed != null;
	let finish_audit = (success) => {
		if (success)
			d.audit('session_revoked actor=' + auth.caller.username + ' target=' + matched_user);
	};
	if (type(d.defer_audit) == 'function')
		d.defer_audit(finish_audit);
	else
		finish_audit(ok);
	if (!ok)
		return { ok: false, error: 'session_destroy_failed', revoked: 0 };
	return { ok: true, revoked: 1 };
};

export function revoke_other_sessions(args, overrides) {
	let d = resolve_deps(overrides);
	let c = d.cursor();
	let auth = require_admin(args, d, c);
	if (!auth.ok)
		return { ok: false, error: auth.error };

	let sessions_map = list_all_sessions(d);
	if (!sessions_map)
		return { ok: false, error: 'session_list_failed' };
	let revoked = 0;
	let failed = 0;
	for (let sid, sess in sessions_map) {
		if (sid == ZERO_SID || type(sess) != 'object')
			continue;
		if (sid == auth.caller.sid)
			continue;
		if (type(sess.data?.username) != 'string' || !length(sess.data.username))
			continue;
		let destroyed = d.ubus_call('session', 'destroy', { ubus_rpc_session: sid });
		if (type(destroyed) == 'object' && destroyed != null)
			revoked++;
		else
			failed++;
	}
	let finish_audit = (success, count) => {
		if (success)
			d.audit('other_sessions_revoked actor=' + auth.caller.username + ' count=' + count);
	};
	if (type(d.defer_audit) == 'function')
		d.defer_audit(finish_audit);
	else
		finish_audit(!failed, revoked);
	if (failed)
		return { ok: false, error: 'session_destroy_failed', revoked: revoked };
	return { ok: true, revoked: revoked };
};

export function set_timeout(args, overrides) {
	let d = resolve_deps(overrides);
	let c = d.cursor();
	let auth = require_admin(args, d, c);
	if (!auth.ok)
		return { ok: false, error: auth.error };

	let tv = validate_timeout(args?.timeout);
	if (!tv.ok)
		return { ok: false, error: tv.error };

	let snaps = {
		luci: snapshot_config(c, 'luci'),
		'easywrt-admins': snapshot_config(c, ADMINS_CONF)
	};
	if (c.get(ADMINS_CONF, 'main') == null)
		c.set(ADMINS_CONF, 'main', 'settings');
	c.set(ADMINS_CONF, 'main', 'session_timeout', '' + tv.value);

	// LuCI passes luci.sauth.sessiontime to rpcd session.login.
	if (c.get('luci', 'sauth') == null)
		c.set('luci', 'sauth', 'internal');
	c.set('luci', 'sauth', 'sessiontime', '' + tv.value);

	if (!commit_configs(c, [ 'luci', ADMINS_CONF ], snaps))
		return { ok: false, error: 'commit_failed' };
	d.chmod_config(ADMINS_PATH);

	d.audit('session_timeout_changed actor=' + auth.caller.username + ' timeout=' + tv.value);
	return { ok: true, timeout: tv.value };
};

// ---- Dropbear SSH keys & hardening ----

function parse_uci_bool(v, def) {
	if (v == null || v === '')
		return def;
	if (v === true || v === 1)
		return true;
	if (v === false || v === 0)
		return false;
	let s = lc(trim('' + v));
	if (s == '1' || s == 'on' || s == 'true' || s == 'yes')
		return true;
	if (s == '0' || s == 'off' || s == 'false' || s == 'no')
		return false;
	return def;
}

function parse_port(v) {
	if (type(v) == 'int')
		return (v >= 1 && v <= 65535) ? v : 22;
	if (type(v) == 'string' && !has_any_ctrl(v)) {
		let m = match(v, /^[0-9]{1,5}$/);
		if (m && m[0] == v) {
			let n = +v;
			if (n >= 1 && n <= 65535)
				return n;
		}
	}
	return 22;
}

function list_uci_values(v) {
	if (type(v) == 'array')
		return filter(v, (x) => type(x) == 'string' && length(trim(x)) > 0);
	if (type(v) == 'string')
		return filter(split(trim(v), /[ \t]+/), (x) => length(x) > 0);
	return [];
}

function collect_networks(c) {
	let nets = {};
	c.foreach('network', 'interface', (s) => {
		if (type(s) == 'object' && type(s['.name']) == 'string' && length(s['.name']))
			nets[s['.name']] = s;
	});
	return nets;
}

function network_interface_devices(name, s) {
	let devices = [];
	for (let d in [ ...list_uci_values(s?.device), ...list_uci_values(s?.ifname) ])
		push(devices, d);
	if (type(s?.type) == 'string' && s.type == 'bridge' && !list_contains(devices, 'br-' + name))
		push(devices, 'br-' + name);
	return devices;
}

function lan_has_current_address(lan, d) {
	let st = null;
	try {
		st = d.interface_status(lan.name);
	} catch (e) {
		return false;
	}
	if (type(st) != 'object' || st == null)
		return false;
	if (st.up !== true && st.up !== 1)
		return false;
	let v4 = st['ipv4-address'];
	if (type(v4) == 'array') {
		for (let a in v4) {
			if (type(a) == 'object' && type(a.address) == 'string' && length(trim(a.address)) && trim(a.address) != '0.0.0.0')
				return true;
		}
	}
	let v6 = st['ipv6-address'];
	if (type(v6) == 'array') {
		for (let a in v6) {
			if (type(a) != 'object' || type(a.address) != 'string')
				continue;
			let addr = lc(trim(a.address));
			if (!length(addr) || addr == '::')
				continue;
			if (match(addr, /^fe[89ab][0-9a-f]:/))
				continue;
			return true;
		}
	}
	return false;
}

function resolve_lan_network(c, nets, d) {
	nets ??= collect_networks(c);
	let name = null;
	if (nets['lan']) {
		name = 'lan';
	} else {
		let candidates = [];
		c.foreach('firewall', 'zone', (z) => {
			let n = lc(type(z?.name) == 'string' ? z.name : '');
			if (n == 'lan' || match(n, /^lan/))
				for (let net in list_uci_values(z.network))
					if (nets[net] && length(network_interface_devices(net, nets[net])) &&
					    !list_contains(candidates, net))
						push(candidates, net);
		});
		if (length(candidates) == 1)
			name = candidates[0];
	}
	if (!name)
		return null;
	let devices = network_interface_devices(name, nets[name]);
	if (!length(devices))
		return null;
	let lan = { name: name, devices: devices };
	if (d && !lan_has_current_address(lan, d))
		return null;
	return lan;
}

function is_lan_restriction(iface, option, lan) {
	if (!lan || type(iface) != 'string' || !length(iface))
		return false;
	if (iface == lan.name)
		return true;
	if (option == 'DirectInterface')
		return list_contains(lan.devices, iface);
	return false;
}

function parse_authorized_keys_line(line) {
	if (length(line) >= MAX_SSH_KEY_LINE)
		return null;
	let clean = trim(replace(line, /\r$/, ''));
	if (!length(clean) || substr(clean, 0, 1) == '#')
		return null;
	let parsed = parse_ssh_public_key(clean);
	if (parsed.ok)
		return parsed;
	let m = match(clean, /^(.*[ \t])?(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)[ \t]+([^ \t]+)([ \t]+.*)?$/);
	if (!m || !m[1])
		return null;
	let comment = m[4] ? trim(m[4]) : '';
	let key_part = m[2] + ' ' + m[3] + (length(comment) ? ' ' + comment : '');
	let key = parse_ssh_public_key(key_part);
	if (!key.ok)
		return null;
	key.restricted = true;
	return key;
}

function read_authorized_keys(path, d) {
	if (type(path) != 'string' || !length(path))
		return [];
	let st = fs.lstat(path);
	if (!st)
		return [];
	if (st.type != 'file')
		return null;
	let expected_uid = d.authorized_keys_uid ?? 0;
	if (st.uid != expected_uid || (st.mode & 0o022) != 0)
		return null;
	let raw = fs.readfile(path);
	if (type(raw) != 'string')
		return null;
	let out = [];
	let lines = split(raw, '\n');
	if (length(lines) && lines[length(lines) - 1] == '')
		splice(lines, length(lines) - 1, 1);
	for (let line in lines) {
		let key = parse_authorized_keys_line(line);
		push(out, { raw: line, key: key });
	}
	return out;
}

function unique_authorized_keys(entries) {
	let out = [];
	let seen = {};
	for (let e in entries) {
		if (!e.key)
			continue;
		let b = e.key.blob_b64;
		if (!(b in seen)) {
			seen[b] = length(out);
			push(out, e.key);
		} else {
			let idx = seen[b];
			if (out[idx].restricted && !e.key.restricted)
				out[idx] = e.key;
		}
	}
	return out;
}

function dropbear_key_support(d) {
	let supported = null;
	try {
		supported = d.dropbear_key_types();
	} catch (e) {
		supported = null;
	}
	return (type(supported) == 'object' && supported != null) ? supported : {};
}

function usable_authorized_keys(entries, d) {
	let supported = dropbear_key_support(d);
	let out = [];
	for (let k in unique_authorized_keys(entries))
		if (supported[k.type] && !k.restricted)
			push(out, k);
	return out;
}

function key_types_known(supported) {
	return length(keys(supported)) > 0;
}

// Every key Dropbear would let in, also keys with options. Unknown support
// counts as accepted here: this list only decides what must not be deleted.
function accepted_authorized_keys(entries, d) {
	let supported = dropbear_key_support(d);
	let known = key_types_known(supported);
	return filter(unique_authorized_keys(entries), (k) => !known || supported[k.type]);
}

function ensure_parent_dir(dir) {
	if (type(dir) != 'string' || !length(dir))
		return false;
	let st = fs.lstat(dir);
	if (st)
		return st.type == 'directory';
	let parent = fs.dirname(dir);
	if (parent && parent != dir && !fs.lstat(parent)) {
		if (!ensure_parent_dir(parent))
			return false;
	}
	if (!fs.mkdir(dir, 0o700))
		return false;
	let nst = fs.lstat(dir);
	if (!nst || nst.type != 'directory')
		return false;
	if (type(fs.chmod) == 'function')
		fs.chmod(dir, 0o700);
	return true;
}

function write_authorized_keys(path, entries, d) {
	let dir = fs.dirname(path);
	if (!ensure_parent_dir(dir))
		return false;
	let dir_st = fs.lstat(dir);
	let expected_uid = d.authorized_keys_uid ?? 0;
	if (!dir_st || dir_st.type != 'directory' || dir_st.uid != expected_uid)
		return false;
	if (type(fs.chmod) == 'function' && !fs.chmod(dir, 0o700))
		return false;
	let st = fs.lstat(path);
	if (st && st.type != 'file')
		return false;
	let raw = d.urandom(8);
	let suffix = '';
	if (type(raw) == 'string' && length(raw) == 8) {
		for (let i = 0; i < 8; i++)
			suffix += sprintf('%02x', ord(raw, i));
	} else {
		suffix = '' + d.now();
	}
	let tmp_path = dir + '/.authorized_keys.tmp.' + suffix;
	let f = fs.open(tmp_path, 'wx', 0o600);
	if (!f)
		return false;
	let payload = '';
	for (let e in entries)
		payload += e.raw + '\n';
	let ok = true;
	if (length(payload) > 0) {
		let wrote = f.write(payload);
		if (wrote != length(payload))
			ok = false;
	}
	if (!f.close())
		ok = false;
	if (!ok) {
		fs.unlink(tmp_path);
		return false;
	}
	if (type(fs.chmod) == 'function' && !fs.chmod(tmp_path, 0o600)) {
		fs.unlink(tmp_path);
		return false;
	}
	if (!fs.rename(tmp_path, path)) {
		fs.unlink(tmp_path);
		return false;
	}
	return true;
}

function dropbear_section_settings(c, sec, lan, nets, d) {
	let iface = '';
	let opt = 'Interface';
	if (type(sec?.DirectInterface) == 'string' && length(trim(sec.DirectInterface)) && !has_any_ctrl(sec.DirectInterface)) {
		iface = trim(sec.DirectInterface);
		opt = 'DirectInterface';
	} else if (type(sec?.Interface) == 'string' && !has_any_ctrl(sec.Interface)) {
		iface = trim(sec.Interface);
	}
	let lan_only = is_lan_restriction(iface, opt, lan);
	// Dropbear listens everywhere while the interface has no address, so what is
	// shown follows the live state. Edits follow the configured value.
	let configured_iface = iface;
	let effective_iface = iface;
	if (length(iface)) {
		let net = nets[iface];
		if (opt == 'Interface') {
			if (!net || !length(network_interface_devices(iface, net)))
				configured_iface = effective_iface = '';
			else if (d && !lan_has_current_address({ name: iface }, d))
				effective_iface = '';
		} else if (net && !length(network_interface_devices(iface, net))) {
			configured_iface = effective_iface = '';
		}
	}
	return {
		sec_name: sec?.['.name'] ?? null,
		enable: parse_uci_bool(sec?.enable, true),
		password_auth: parse_uci_bool(sec?.PasswordAuth, true),
		root_password_auth: parse_uci_bool(sec?.RootPasswordAuth, true),
		root_login: parse_uci_bool(sec?.RootLogin, true),
		lan_only: lan_only,
		interface: effective_iface,
		configured_lan_only: is_lan_restriction(iface, opt, resolve_lan_network(c, nets)),
		configured_interface: configured_iface,
		interface_option: opt,
		port: parse_port(sec?.Port)
	};
}

function load_dropbear_settings(c, d) {
	let nets = collect_networks(c);
	let lan = resolve_lan_network(c, nets, d);
	let sections = [];
	c.foreach(DROPBEAR_CONF, 'dropbear', (s) => {
		if (type(s) == 'object')
			push(sections, dropbear_section_settings(c, s, lan, nets, d));
	});
	if (!length(sections)) {
		return {
			sec_name: null,
			enable: true,
			password_auth: true,
			root_password_auth: true,
			root_login: true,
			lan_only: false,
			interface: '',
			interface_option: 'Interface',
			port: 22,
			sections: []
		};
	}
	let enabled = filter(sections, (s) => s.enable);
	let active = length(enabled) ? enabled : sections;
	let first = active[0];
	let same_iface = true;
	for (let s in active)
		if (s.interface != first.interface)
			same_iface = false;
	let all_lan = true;
	let any_pw = false;
	let any_root_pw = false;
	let any_root_login = false;
	for (let s in active) {
		if (!s.lan_only)
			all_lan = false;
		if (s.password_auth)
			any_pw = true;
		if (s.root_password_auth)
			any_root_pw = true;
		if (s.root_login)
			any_root_login = true;
	}
	return {
		sec_name: first.sec_name,
		enable: length(enabled) > 0,
		password_auth: any_pw,
		root_password_auth: any_root_pw,
		root_login: any_root_login,
		lan_only: all_lan,
		interface: same_iface ? first.interface : '',
		interface_option: first.interface_option,
		port: first.port,
		sections: sections
	};
}

function public_ssh_section(s) {
	return {
		name: s.sec_name,
		enable: s.enable,
		password_auth: s.password_auth,
		root_password_auth: s.root_password_auth,
		root_login: s.root_login,
		lan_only: s.lan_only,
		interface: s.interface,
		port: s.port
	};
}

function public_ssh_settings(s) {
	return {
		enable: s.enable,
		password_auth: s.password_auth,
		root_password_auth: s.root_password_auth,
		root_login: s.root_login,
		lan_only: s.lan_only,
		interface: s.interface,
		port: s.port,
		sections: map(s.sections ?? [], public_ssh_section)
	};
}

function public_ssh_key(k) {
	return {
		type: k.type,
		comment: k.comment,
		fingerprint: k.fingerprint,
		restricted: !!k.restricted
	};
}

function ssh_password_login_available(settings) {
	let sections = settings.sections ?? [];
	if (!length(sections))
		return !!(settings.enable && settings.password_auth && settings.root_password_auth && settings.root_login !== false);
	for (let s in sections)
		if (s.enable && s.password_auth && s.root_password_auth && s.root_login !== false)
			return true;
	return false;
}

function ssh_root_key_login_available(settings) {
	let sections = settings.sections ?? [];
	if (!length(sections))
		return !!(settings.enable && settings.root_login !== false);
	for (let s in sections)
		if (s.enable && s.root_login !== false)
			return true;
	return false;
}

function run_dropbear_reload(d, cb) {
	let called = false;
	let timer = null;
	let once = (ok) => {
		if (called) return;
		called = true;
		if (timer != null && type(timer.cancel) == 'function') {
			try { timer.cancel(); } catch (e) {}
		}
		cb(ok);
	};
	if (type(d.reload_dropbear_async) == 'function') {
		if (type(d.ssh_reload_timeout) == 'function') {
			try {
				timer = d.ssh_reload_timeout(16000, () => once(false));
			} catch (e) {
				timer = null;
			}
		}
		try {
			let ret = d.reload_dropbear_async(once);
			if (ret !== true && !called)
				once(false);
		} catch (e) {
			once(false);
		}
		return false;
	}
	once(!!d.reload_dropbear());
	return true;
}

export function ssh_get(args, overrides) {
	let d = resolve_deps(overrides);
	let c = d.cursor();
	let auth = require_admin(args, d, c);
	if (!auth.ok)
		return { ok: false, error: auth.error };
	if (!d.dropbear_installed())
		return { ok: true, installed: false, available: false, keys: [], settings: null };
	let entries = read_authorized_keys(d.authorized_keys_path, d);
	if (entries == null)
		return { ok: false, error: 'unsafe_authorized_keys' };
	let keys = unique_authorized_keys(entries);
	let supported = dropbear_key_support(d);
	let settings = load_dropbear_settings(c, d);
	return {
		ok: true,
		installed: true,
		available: true,
		key_types_known: key_types_known(supported),
		keys: map(keys, (k) => {
			let out = public_ssh_key(k);
			out.usable = !!supported[k.type];
			return out;
		}),
		settings: public_ssh_settings(settings)
	};
};

export function ssh_key_add(args, overrides) {
	let d = resolve_deps(overrides);
	let c = d.cursor();
	let auth = require_admin(args, d, c);
	if (!auth.ok)
		return { ok: false, error: auth.error };
	if (!d.dropbear_installed())
		return { ok: false, error: 'dropbear_not_installed' };
	let step = verify_step_up(auth.caller.username, args?.current_password, auth.login, auth.meta, d);
	if (!step.ok)
		return { ok: false, error: step.error };
	if (ssh_change_running())
		return { ok: false, error: 'ssh_busy' };

	let parsed = parse_ssh_public_key(args?.key, args?.comment);
	if (!parsed.ok)
		return { ok: false, error: parsed.error };
	let supported = dropbear_key_support(d);
	let support_known = false;
	for (let t in supported) {
		support_known = true;
		break;
	}
	if (support_known && !supported[parsed.type])
		return { ok: false, error: 'unsupported_ssh_key' };

	let entries = read_authorized_keys(d.authorized_keys_path, d);
	if (entries == null)
		return { ok: false, error: 'unsafe_authorized_keys' };
	for (let existing in unique_authorized_keys(entries)) {
		if (existing.blob_b64 == parsed.blob_b64 || existing.fingerprint == parsed.fingerprint)
			return { ok: false, error: 'duplicate_key' };
	}

	push(entries, { raw: parsed.line, key: parsed });
	if (!write_authorized_keys(d.authorized_keys_path, entries, d))
		return { ok: false, error: 'write_failed' };

	d.audit('ssh_key_added actor=' + auth.caller.username + ' type=' + parsed.type + ' fp=' + parsed.fingerprint);
	return {
		ok: true,
		key: public_ssh_key(parsed),
		count: length(unique_authorized_keys(entries))
	};
};

export function ssh_key_delete(args, overrides) {
	let d = resolve_deps(overrides);
	let c = d.cursor();
	let auth = require_admin(args, d, c);
	if (!auth.ok)
		return { ok: false, error: auth.error };
	if (!d.dropbear_installed())
		return { ok: false, error: 'dropbear_not_installed' };
	let step = verify_step_up(auth.caller.username, args?.current_password, auth.login, auth.meta, d);
	if (!step.ok)
		return { ok: false, error: step.error };
	if (ssh_change_running())
		return { ok: false, error: 'ssh_busy' };

	let fv = validate_ssh_fingerprint(args?.fingerprint);
	if (!fv.ok)
		return { ok: false, error: fv.error };

	let entries = read_authorized_keys(d.authorized_keys_path, d);
	if (entries == null)
		return { ok: false, error: 'unsafe_authorized_keys' };
	let removed = null;
	for (let k in unique_authorized_keys(entries))
		if (k.fingerprint == fv.value)
			removed = k;
	if (!removed)
		return { ok: false, error: 'not_found' };

	let settings = load_dropbear_settings(c, d);
	let usable = usable_authorized_keys(entries, d);
	let accepted = accepted_authorized_keys(entries, d);
	let is_last = (list) => length(list) > 0 &&
		length(filter(list, (k) => k.fingerprint != fv.value)) == 0;
	if (ssh_root_key_login_available(settings) && !ssh_password_login_available(settings) &&
	    (is_last(usable) || is_last(accepted)))
		return { ok: false, error: 'ssh_lockout_last_key' };

	let kept = [];
	for (let e in entries) {
		if (e.key && e.key.fingerprint == fv.value)
			continue;
		push(kept, e);
	}
	if (!write_authorized_keys(d.authorized_keys_path, kept, d))
		return { ok: false, error: 'write_failed' };

	d.audit('ssh_key_deleted actor=' + auth.caller.username + ' type=' + removed.type + ' fp=' + removed.fingerprint);
	return {
		ok: true,
		deleted: removed.fingerprint,
		count: length(unique_authorized_keys(kept))
	};
};

function lan_option_value_matches(opt, val, lan) {
	if (!lan || type(val) != 'string')
		return false;
	let v = trim(val);
	if (!length(v))
		return false;
	if (opt == 'Interface')
		return v == lan.name;
	return list_contains(lan.devices, v);
}

export function ssh_settings_set(args, overrides, done) {
	let d = resolve_deps(overrides);
	let c = d.cursor();
	let has_cb = type(done) == 'function';
	let sync_result = null;
	function reply(res) {
		if (has_cb) {
			done(res);
			return null;
		}
		sync_result = res;
		return res;
	}

	let auth = require_admin(args, d, c);
	if (!auth.ok)
		return reply({ ok: false, error: auth.error });
	if (!d.dropbear_installed())
		return reply({ ok: false, error: 'dropbear_not_installed' });
	let step = verify_step_up(auth.caller.username, args?.current_password, auth.login, auth.meta, d);
	if (!step.ok)
		return reply({ ok: false, error: step.error });
	if (ssh_change_running())
		return reply({ ok: false, error: 'ssh_busy' });

	let cur = load_dropbear_settings(c, d);
	let has_enable = args?.enable != null;
	let want_enable = has_enable ? parse_uci_bool(args.enable, cur.enable) : false;
	let has_pw = args?.password_auth != null;
	let want_pw = has_pw ? parse_uci_bool(args.password_auth, cur.password_auth) : false;
	let has_root = args?.root_password_auth != null;
	let want_root = has_root ? parse_uci_bool(args.root_password_auth, cur.root_password_auth) : false;
	let has_lan = args?.lan_only != null;
	let want_lan = has_lan ? parse_uci_bool(args.lan_only, cur.lan_only) : false;
	let replace_interface = is_bool_true(args?.replace_interface);

	let plans = [];
	function add_plan(name, old, s) {
		let p = {
			name: name,
			old: old,
			created: false,
			writes: {},
			enable: s.enable,
			password_auth: s.password_auth,
			root_password_auth: s.root_password_auth,
			root_login: s.root_login,
			lan_only: s.configured_lan_only,
			live_lan_only: s.lan_only,
			interface: s.configured_interface,
			interface_option: s.interface_option
		};
		push(plans, p);
		return p;
	}
	if (length(cur.sections)) {
		for (let s in cur.sections)
			add_plan(s.sec_name, c.get_all(DROPBEAR_CONF, s.sec_name), s);
	} else {
		add_plan(null, null, {
			enable: true,
			password_auth: true,
			root_password_auth: true,
			root_login: true,
			lan_only: false,
			interface: '',
			interface_option: 'Interface'
		});
	}

	function record(p, opt, val) {
		let old_raw = p.old ? p.old[opt] : null;
		if (old_raw == null)
			old_raw = null;
		if (!(opt in p.writes))
			p.writes[opt] = { old: old_raw, val: val };
		else
			p.writes[opt].val = val;
		if (p.writes[opt].val == null && p.writes[opt].old == null)
			delete p.writes[opt];
		else if (p.writes[opt].val != null && p.writes[opt].old != null && p.writes[opt].val == p.writes[opt].old)
			delete p.writes[opt];
	}

	if (has_enable) {
		if (!want_enable) {
			for (let p in plans) {
				if (p.enable) {
					p.enable = false;
					record(p, 'enable', '0');
				}
			}
		} else {
			let any_enabled = false;
			for (let p in plans)
				if (p.enable)
					any_enabled = true;
			if (!any_enabled) {
				let p = plans[0];
				p.enable = true;
				record(p, 'enable', '1');
			}
		}
	}

	let primary = null;
	for (let p in plans)
		if (p.enable) {
			primary = p;
			break;
		}

	function apply_password(opt, field, want) {
		if (!want) {
			for (let p in plans) {
				if (p.enable && p[field]) {
					p[field] = false;
					record(p, opt, 'off');
				}
			}
		} else if (primary && !primary[field]) {
			primary[field] = true;
			record(primary, opt, 'on');
		}
	}
	if (has_pw)
		apply_password('PasswordAuth', 'password_auth', want_pw);
	if (has_root)
		apply_password('RootPasswordAuth', 'root_password_auth', want_root);

	let enabled_after = filter(plans, (p) => p.enable);
	let turning_off = has_enable && cur.enable && !want_enable;
	if (length(enabled_after) == 0 && !turning_off && (has_pw || has_root || has_lan))
		return reply({ ok: false, error: 'ssh_disabled' });

	if (has_lan) {
		if (want_lan) {
			let custom = false;
			for (let p in plans)
				if (p.enable && length(p.interface) && !p.lan_only)
					custom = true;
			if (custom && !replace_interface)
				return reply({ ok: false, error: 'custom_interface_conflict' });
			let need_live = false;
			for (let p in plans)
				if (p.enable && !p.live_lan_only)
					need_live = true;
			let lan = resolve_lan_network(c, null, need_live ? d : null);
			if (!lan)
				return reply({ ok: false, error: 'lan_interface_missing' });
			for (let p in plans) {
				if (!p.enable || p.lan_only)
					continue;
				if (p.interface != lan.name) {
					p.interface = lan.name;
					record(p, 'Interface', lan.name);
				}
				if (p.old && p.old.DirectInterface != null)
					record(p, 'DirectInterface', null);
				p.interface_option = 'Interface';
				p.lan_only = true;
			}
		} else {
			let lan = resolve_lan_network(c);
			if (lan) {
				for (let p in plans) {
					if (!p.enable || !p.lan_only)
						continue;
					let old_iface = p.old ? p.old.Interface : null;
					let old_direct = p.old ? p.old.DirectInterface : null;
					let removed = false;
					let iface_is_lan = old_iface != null && lan_option_value_matches('Interface', old_iface, lan);
					let direct_is_lan = old_direct != null && lan_option_value_matches('DirectInterface', old_direct, lan);
					if (iface_is_lan) {
						record(p, 'Interface', null);
						removed = true;
					}
					if (direct_is_lan) {
						record(p, 'DirectInterface', null);
						removed = true;
					}
					if (removed) {
						p.lan_only = false;
						if (old_direct != null && !direct_is_lan) {
							p.interface = trim('' + old_direct);
							p.interface_option = 'DirectInterface';
						} else if (old_iface != null && !iface_is_lan) {
							p.interface = trim('' + old_iface);
							p.interface_option = 'Interface';
						} else {
							p.interface = '';
							p.interface_option = 'Interface';
						}
					}
				}
			}
		}
	}

	if (length(enabled_after)) {
		let root_pw_login = false;
		let root_key_login = false;
		for (let p in enabled_after) {
			if (p.root_login === false)
				continue;
			root_key_login = true;
			if (p.password_auth && p.root_password_auth)
				root_pw_login = true;
		}
		if (root_key_login && !root_pw_login) {
			let entries = read_authorized_keys(d.authorized_keys_path, d);
			if (entries == null)
				return reply({ ok: false, error: 'unsafe_authorized_keys' });
			if (length(usable_authorized_keys(entries, d)) == 0)
				return reply({ ok: false, error: 'ssh_lockout_no_keys' });
		}
	}

	let wrote_any = false;
	let dropbear_snap = snapshot_config(c, DROPBEAR_CONF);
	for (let p in plans) {
		let has_writes = false;
		for (let opt, w in p.writes)
			has_writes = true;
		if (!has_writes)
			continue;
		if (p.name == null) {
			p.name = c.add(DROPBEAR_CONF, 'dropbear');
			p.created = true;
		}
		for (let opt, w in p.writes) {
			if (w.val == null)
				c.delete(DROPBEAR_CONF, p.name, opt);
			else
				c.set(DROPBEAR_CONF, p.name, opt, w.val);
		}
		wrote_any = true;
	}
	if (!wrote_any)
		return reply({ ok: true, settings: public_ssh_settings(load_dropbear_settings(c, d)) });

	function restore_dropbear_snapshot() {
		if (type(c.revert) == 'function')
			c.revert(DROPBEAR_CONF);
		restore_config(c, DROPBEAR_CONF, dropbear_snap);
	}
	if (!c.commit(DROPBEAR_CONF)) {
		restore_dropbear_snapshot();
		return reply({ ok: false, error: 'commit_failed' });
	}

	let finished = false;
	function finish(res) {
		if (finished)
			return;
		finished = true;
		ssh_change_until = 0;
		reply(res);
	}

	function restore_sections() {
		restore_dropbear_snapshot();
	}

	function after_reload(ok) {
		if (ok) {
			let final = load_dropbear_settings(c, d);
			let final_lan_only = final.lan_only;
			let final_sections = filter(final.sections ?? [], (s) => s.enable);
			let scope = 'all';
			if (length(final_sections)) {
				let all_lan = true;
				let any_custom = false;
				for (let s in final_sections) {
					if (!s.lan_only)
						all_lan = false;
					if (!s.lan_only && length(s.interface))
						any_custom = true;
				}
				scope = all_lan ? 'lan' : (any_custom ? 'custom' : 'all');
			} else if (final_lan_only) {
				scope = 'lan';
			} else if (length(final.interface)) {
				scope = 'custom';
			}
			d.audit('ssh_settings_updated actor=' + auth.caller.username +
				' enable=' + (final.enable ? '1' : '0') +
				' password_auth=' + (final.password_auth ? '1' : '0') +
				' root_password_auth=' + (final.root_password_auth ? '1' : '0') +
				' lan_only=' + (final_lan_only ? '1' : '0') +
				' scope=' + scope);
			finish({ ok: true, settings: public_ssh_settings(final) });
			return;
		}
		restore_sections();
		if (!c.commit(DROPBEAR_CONF)) {
			restore_dropbear_snapshot();
			finish({ ok: false, error: 'reload_failed_rollback_failed' });
			return;
		}
		run_dropbear_reload(d, (ok2) => {
			finish({ ok: false, error: ok2 ? 'reload_failed_restored' : 'reload_failed_not_running' });
		});
	}

	ssh_change_until = clock(true)[0] + SSH_CHANGE_MAX_SECONDS;
	try {
		run_dropbear_reload(d, after_reload);
	} catch (e) {
		ssh_change_until = 0;
		restore_sections();
		if (!c.commit(DROPBEAR_CONF))
			restore_dropbear_snapshot();
		return reply({ ok: false, error: 'reload_failed_restored' });
	}
	return has_cb ? null : sync_result;
};
