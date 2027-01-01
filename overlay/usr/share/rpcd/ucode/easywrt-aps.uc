'use strict';
import * as fs from 'fs';

const base = '/etc/easywrt-aps', cache = '/tmp/easywrt-aps';
const files = ['enabled', 'proof', 'known_hosts', 'host.pub', 'address', 'port', 'name', 'key.pub', 'key', 'deployed', 'deployed.json', 'pending-deploy.json'];
const wifiFile = base + '/wifi.json', groupsFile = base + '/groups.json', backupRoot = base + '/backups';
const ENC = [ 'none', 'owe', 'psk2', 'sae', 'sae-mixed', 'psk-mixed' ];
function has_break(v) { return type(v) == 'string' && (index(v, '\n') >= 0 || index(v, '\r') >= 0); }
function shq(s) { return "'" + replace('' + s, "'", "'\\''") + "'"; }
function idof(mac) {
	if (type(mac) != 'string' || has_break(mac) || !match(mac, /^[0-9a-fA-F][02468aAcCeE](:[0-9a-fA-F]{2}){5}$/) || mac == '00:00:00:00:00:00') return null;
	return lc(join('', split(mac, ':')));
}
function address(v) {
	if (type(v) != 'string' || has_break(v)) return false;
	let a = split(v, '.');
	if (length(a) != 4) return false;
	for (let n in a) if (!match(n, /^(0|[1-9][0-9]{0,2})$/) || +n > 255) return false;
	return a[0] == '10' || (a[0] == '192' && a[1] == '168') || (a[0] == '172' && +a[1] >= 16 && +a[1] <= 31);
}
function lookup(ip) {
	// A single ping populates ARP even when ICMP replies are disabled.
	system(`/bin/ping -c 1 -W 1 ${shq(ip)} >/dev/null 2>&1`);
	let mac;
	for (let line in split(fs.readfile('/proc/net/arp') || '', '\n')) {
		let row = split(line, /[ \t]+/);
		if (row[0] !== ip || row[2] !== '0x2' || !idof(row[3])) continue;
		if (mac && mac !== row[3]) return null;
		mac = row[3];
	}
	return mac;
}
let readyCache = null;
function sshKey(path) {
	let st = fs.stat(path);
	return st ? sprintf('%d.%d:%d:%d:%d:%d:%d', st.dev.major, st.dev.minor, st.inode, st.size, st.mtime, st.ctime, st.mode) : '-';
}
function ready() {
	let key = sshKey('/usr/bin/ssh-keygen') + '|' + sshKey('/usr/bin/ssh');
	if (readyCache && readyCache.key == key) return readyCache.ok;
	let ok = !!fs.access('/usr/bin/ssh-keygen', 'x') && system('/usr/bin/ssh -V 2>&1 | grep -q ^OpenSSH_') == 0;
	// Only cache success; a missing OpenSSH is retried on the next call.
	readyCache = ok ? { key, ok: true } : null;
	return ok;
}
function read(dir, key) { return trim(fs.readfile(dir + '/' + key, 2048) || ''); }
function put(dir, key, value) {
	return fs.writefile(dir + '/' + key, value + '\n') == length(value) + 1;
}
function ensureBase() {
	if (!fs.access(base) && !fs.mkdir(base, 0700)) return false;
	return fs.lstat(base)?.type == 'directory' && !!fs.chmod(base, 0700);
}
function cache_ok() {
	let st = fs.lstat(cache);
	return !!st && st.type == 'directory' && st.uid == 0;
}
function ensureCache() {
	let st = fs.lstat(cache);
	if (!st) {
		if (!fs.mkdir(cache, 0o700)) return false;
		st = fs.lstat(cache);
	}
	if (!st || st.type != 'directory' || st.uid != 0) return false;
	if ((st.mode & 0o077) != 0 && !fs.chmod(cache, 0o700)) return false;
	st = fs.lstat(cache);
	return !!st && st.type == 'directory' && st.uid == 0 && (st.mode & 0o077) == 0;
}
function readJson(path, fallback) {
	try {
		let raw = fs.readfile(path, 262144);
		if (!raw) return fallback;
		let value = json(raw);
		return type(value) == 'object' ? value : fallback;
	} catch (e) { return fallback; }
}
function writePrivate(path, data) {
	let tmp = path + '.new';
	fs.unlink(tmp);
	let f = fs.open(tmp, 'wx', 0o600);
	if (!f) return false;
	let ok = f.write(data) == length(data);
	f.close();
	if (!ok || fs.lstat(tmp)?.size != length(data) || !fs.chmod(tmp, 0o600) || !fs.rename(tmp, path)) {
		fs.unlink(tmp);
		return false;
	}
	return true;
}
function writeJson(path, obj) { return writePrivate(path, sprintf('%J\n', obj)); }
function cleanName(v, max) {
	return type(v) == 'string' && length(v) >= 1 && length(v) <= max && !match(v, /[[:cntrl:]]/);
}
function cleanSsid(v) {
	return type(v) == 'string' && length(v) >= 1 && length(v) <= 32 && trim(v) != '' && !match(v, /[[:cntrl:]]/);
}
function validKey(k, enc) {
	if (enc == 'none' || enc == 'owe') return k == null || k == '';
	if (type(k) != 'string') return false;
	if (length(k) == 64 && match(k, /^[0-9a-fA-F]{64}$/)) return true;
	return length(k) >= 8 && length(k) <= 63 && match(k, /^[ -~]+$/);
}
function wifiAll() {
	let doc = readJson(wifiFile, {}), out = [];
	for (let x in (type(doc.items) == 'array' ? doc.items : []))
		if (type(x) == 'object' && !has_break(x.id) && match(x.id ?? '', /^[a-z0-9_]{1,16}$/)) push(out, x);
	return out;
}
function publicWifi(x) {
	return { id: x.id, name: x.name, ssid: x.ssid, encryption: x.encryption, network: x.network, bands: x.bands,
		has_key: !!x.key, isolate: x.isolate === true, ieee80211k: x.ieee80211k === true, bss_transition: x.bss_transition === true };
}
function wifiList() { return { definitions: map(wifiAll(), publicWifi) }; }
function wifiNext(doc, items) {
	let next = type(doc.next) == 'int' && doc.next >= 1 ? doc.next : 1;
	for (let x in items) {
		let m = match(x.id ?? '', /^wifi([0-9]{1,6})$/);
		if (m && +m[1] >= next) next = +m[1] + 1;
	}
	return next;
}
function wifiSave(req) {
	let a = req.args, doc = readJson(wifiFile, {}), items = wifiAll(), id = trim(a.id || ''), name = trim(a.name || '');
	let nextId = wifiNext(doc, items);
	let ssid = a.ssid, enc = a.encryption, network = trim(a.network || 'lan');
	if ((id && (has_break(a.id) || has_break(id) || !match(id, /^[a-z0-9_]{1,16}$/))) || has_break(a.network)) return { error: 'invalid' };
	if (!cleanName(name, 64) || !cleanSsid(ssid) || !(enc in ENC) || has_break(network) || !match(network, /^[a-zA-Z0-9_]{1,15}$/)) return { error: 'invalid' };
	let bands = [];
	for (let b in (type(a.bands) == 'array' ? a.bands : []))
		if ((b in [ '2g', '5g', '6g' ]) && index(bands, b) < 0) push(bands, b);
	if (!length(bands)) return { error: 'invalid' };
	let existing = id ? filter(items, x => x.id == id)[0] : null;
	if (id && !existing) return { error: 'not_found' };
	if (a.isolate != null && type(a.isolate) != 'bool') return { error: 'invalid' };
	if (a.ieee80211k != null && type(a.ieee80211k) != 'bool') return { error: 'invalid' };
	if (a.bss_transition != null && type(a.bss_transition) != 'bool') return { error: 'invalid' };
	let isolate = a.isolate != null ? a.isolate : !!(existing && existing.isolate === true);
	let ieee80211k = a.ieee80211k != null ? a.ieee80211k : !!(existing && existing.ieee80211k === true);
	let bss_transition = a.bss_transition != null ? a.bss_transition : !!(existing && existing.bss_transition === true);
	let key = type(a.key) == 'string' ? a.key : '';
	if (enc == 'none' || enc == 'owe') key = '';
	else if (!key && existing && existing.encryption == enc) key = existing.key || '';
	if (!validKey(key, enc)) return { error: 'key' };
	if (!id) {
		if (length(items) >= 32) return { error: 'limit' };
		while (length(filter(items, x => x.id == 'wifi' + nextId))) nextId = nextId + 1;
		id = 'wifi' + nextId;
		nextId = nextId + 1;
	}
	let def = { id, name, ssid, encryption: enc, key, network, bands };
	if (isolate) def.isolate = true;
	if (ieee80211k) def.ieee80211k = true;
	if (bss_transition) def.bss_transition = true;
	let next = [];
	for (let x in items) if (!existing || x.id != id) push(next, x);
	push(next, def);
	if (!ensureBase() || !writeJson(wifiFile, { items: next, next: nextId })) return { error: 'save' };
	return { ok: true, definition: publicWifi(def) };
}
function wifiRemove(req) {
	let id = req.args.id;
	if (type(id) != 'string' || has_break(id) || !match(id, /^[a-z0-9_]{1,16}$/)) return { error: 'invalid' };
	let doc = readJson(wifiFile, {}), items = wifiAll(), nextId = wifiNext(doc, items), found = false, next = [];
	for (let x in items) { if (x.id == id) found = true; else push(next, x); }
	if (!found) return { error: 'not_found' };
	if (!ensureBase() || !writeJson(wifiFile, { items: next, next: nextId })) return { error: 'save' };
	return { ok: true };
}
function groupsAll() {
	let doc = readJson(groupsFile, {}), out = [];
	for (let x in (type(doc.groups) == 'array' ? doc.groups : []))
		if (type(x) == 'object' && !has_break(x.id) && match(x.id ?? '', /^[a-z0-9_]{1,16}$/) && type(x.members) == 'array') push(out, x);
	return out;
}
function groupsList() { return { groups: groupsAll() }; }
function groupSave(req) {
	let a = req.args, items = groupsAll(), id = trim(a.id || ''), name = trim(a.name || '');
	if (id && (has_break(a.id) || has_break(id) || !match(id, /^[a-z0-9_]{1,16}$/))) return { error: 'invalid' };
	if (!cleanName(name, 64)) return { error: 'invalid' };
	let members = [];
	for (let m in (type(a.members) == 'array' ? a.members : [])) {
		let mid = idof(m);
		if (!mid) return { error: 'invalid' };
		if (index(members, mid) < 0) push(members, mid);
	}
	if (!length(members) || length(members) > 32) return { error: length(members) ? 'limit' : 'invalid' };
	let existing = id ? filter(items, x => x.id == id)[0] : null;
	if (id && !existing) return { error: 'not_found' };
	if (!id) {
		if (length(items) >= 32) return { error: 'limit' };
		let n = 1;
		while (length(filter(items, x => x.id == 'group' + n))) n = n + 1;
		id = 'group' + n;
	}
	let group = { id, name, members };
	let next = [];
	for (let x in items) if (!existing || x.id != id) push(next, x);
	push(next, group);
	if (!ensureBase() || !writeJson(groupsFile, { groups: next })) return { error: 'save' };
	return { ok: true, group };
}
function groupRemove(req) {
	let id = req.args.id;
	if (type(id) != 'string' || has_break(id) || !match(id, /^[a-z0-9_]{1,16}$/)) return { error: 'invalid' };
	let items = groupsAll(), found = false, next = [];
	for (let x in items) { if (x.id == id) found = true; else push(next, x); }
	if (!found) return { error: 'not_found' };
	if (!ensureBase() || !writeJson(groupsFile, { groups: next })) return { error: 'save' };
	return { ok: true };
}
function backupDir(id) { return backupRoot + '/' + id; }
function listBackups(id) {
	let dir = backupDir(id), out = [];
	for (let f in (fs.lsdir(dir) || [])) {
		let m = match(f, /^([0-9]{9,12})\.conf$/);
		if (!m) continue;
		let st = fs.lstat(dir + '/' + f);
		if (!st || st.type != 'file' || st.size <= 0 || st.size > 65536) continue;
		push(out, { ts: +m[1], size: st.size });
	}
	sort(out, (a, b) => b.ts - a.ts);
	return out;
}
function storeBackup(id, raw) {
	if (!ensureBase()) return null;
	if (!fs.access(backupRoot) && !fs.mkdir(backupRoot, 0700)) return null;
	if (fs.lstat(backupRoot)?.type != 'directory' || !fs.chmod(backupRoot, 0700)) return null;
	let dir = backupDir(id);
	if (!fs.access(dir) && !fs.mkdir(dir, 0700)) return null;
	if (fs.lstat(dir)?.type != 'directory' || !fs.chmod(dir, 0700)) return null;
	let ts = time();
	while (fs.access(dir + '/' + ts + '.conf')) ts++;
	return writePrivate(dir + '/' + ts + '.conf', raw) ? ts : null;
}
function pollRead(args, limit) {
	if (has_break(args)) return null;
	let p = fs.popen('/usr/libexec/easywrt-ap-poll ' + args, 'r');
	if (!p) return null;
	let raw = p.read('all');
	let rc = p.close();
	if (rc || raw == null || length(raw) > limit) return null;
	return raw;
}
function touchActive() {
	if (ensureCache()) writePrivate(cache + '/active', '' + time() + '\n');
}
function staleAps(now) {
	if (!cache_ok() || fs.lstat(base + '/poll-disabled')) return false;
	for (let id in (fs.lsdir(base) || [])) {
		if (!match(id, /^[a-f0-9]{12}$/)) continue;
		let dir = base + '/' + id;
		if (fs.lstat(dir)?.type != 'directory' || !fs.access(dir + '/enabled')) continue;
		let r = null;
		try { let raw = fs.readfile(cache + '/' + id + '.json', 262144); r = raw ? json(raw) : null; } catch (e) {}
		if (r && type(r.ts) == 'int' && now - r.ts > 25) return true;
	}
	return false;
}
function list(req) {
	let light = req?.args?.light === true;
	let now = time();
	touchActive();
	// In the background: a hung AP must not hold rpcd for its 8 s timeout.
	if (staleAps(now)) system('/usr/libexec/easywrt-ap-poll cycle >/dev/null 2>&1 &');
	let aps = [];
	const cacheOk = cache_ok();
	for (let id in (fs.lsdir(base) || [])) {
		let dir = base + '/' + id;
		if (!match(id, /^[a-f0-9]{12}$/) || fs.lstat(dir)?.type != 'directory') continue;
		let mac = uc(join(':', map(match(id, /../g), m => m[0])));
		let ap = { id, mac, name: read(dir, 'name') || mac, address: read(dir, 'address'),
			port: +read(dir, 'port'), source: 'native', pending: !fs.access(dir + '/enabled'), online: false, clients: [], ports: [] };
		if (!ap.pending) {
			ap.error = 'waiting';
			try {
				let raw = cacheOk ? fs.readfile(cache + '/' + id + '.json', 262144) : null;
				let r = raw ? json(raw) : null;
				if (r && type(r.ts) == 'int' && r.ts <= time() + 5 && time() - r.ts < 180 && type(r.clients) == 'array') {
					ap.updated = r.ts;
					ap.online = r.online === true;
					ap.error = ap.online ? '' : (r.error || 'offline');
					ap.clients = ap.online ? r.clients : [];
					ap.chanai = ap.online && r.chanai === true;
					ap.manage = r.manage === true;
					if (ap.manage) ap.ctl = type(r.ctl) == 'int' && r.ctl >= 1 ? r.ctl : 1;
					ap.channels = ap.online ? (r.channels ?? []) : [];
					if (ap.online && r.version) {
						ap.version = r.version;
						ap.upgrade = r.upgrade;
						ap.target = r.target;
						ap.board = r.board;
					}
					if (ap.online && r.stats && type(r.stats) == 'object') ap.stats = r.stats;
					if (ap.online && type(r.radios) == 'array') ap.radios = r.radios;
					if (ap.online && type(r.hardware) == 'object') ap.hardware = r.hardware;
					if (ap.online && type(r.mesh_macs) == 'array' && length(r.mesh_macs)) ap.mesh_macs = r.mesh_macs;
					if (ap.online && type(r.ports) == 'array') {
						ap.ports = r.ports;
						if (r.uplink?.confirmed === true) ap.uplink = r.uplink;
					}
				} else if (r) ap.error = 'stale';
			} catch (e) { ap.error = 'invalid'; }
		}
		push(aps, ap);
	}
	if (light) aps = map(aps, ap => ({ id: ap.id, mac: ap.mac, name: ap.name, source: ap.source, pending: ap.pending,
		online: ap.online, chanai: ap.chanai === true, channels: ap.channels ?? [] }));
	return light ? { aps } : { aps, ready: ready() };
}
// Lookout is optional. Never send its full snapshot (DNS, flows, etc.) to LuCI.
function roams() {
	try {
		let raw = fs.readfile('/tmp/lookout/state.json', 2097152);
		if (!raw) return {};
		let state = json(raw), names = {}, moves = [];
		if (type(state.ts) != 'int' || state.ts > time() + 5 || type(state.devices) != 'array') return {};
		for (let n in state.nodes) {
			if (type(n.id) == 'string' && type(n.name) == 'string') names[n.id] = substr(n.name, 0, 64);
		}
		for (let d in state.devices) {
			if (type(d.mac) != 'string' || !idof(d.mac) || type(d.roams) != 'array') continue;
			for (let r in slice(d.roams, -50)) {
				if (type(r) != 'array' || type(r[0]) != 'int' || r[0] <= 0 || r[0] > state.ts ||
				    type(r[1]) != 'string' || type(r[2]) != 'string' || r[1] == r[2] || !names[r[1]] || !names[r[2]]) continue;
				push(moves, { ts: r[0], mac: uc(d.mac), from: names[r[1]], to: names[r[2]] });
			}
		}
		sort(moves, (a, b) => b.ts - a.ts);
		return { ts: state.ts, moves: slice(moves, 0, 100) };
	} catch (e) { return {}; }
}
function script(id, kind, proof, updates, chanai, manage) {
	let pub = split(read(base + '/' + id, 'key.pub'), ' ');
	if (pub[0] != 'ssh-ed25519' || !match(pub[1] || '', /^AAAA[A-Za-z0-9+\/=]{64}$/)) return null;
	let template = fs.readfile('/usr/share/easywrt/ap-' + kind + '.sh');
	if (!template) return null;
	template = replace(replace(template, '@PUBLIC@', 'ssh-ed25519 ' + pub[1]), '@ID@', id);
	template = replace(template, '@UPDATES@', updates === true ? '1' : '0');
	template = replace(template, '@CHANAI@', chanai === true ? '1' : '0');
	template = replace(template, '@MANAGE@', manage === true ? '1' : '0');
	return replace(template, '@PROOF@', proof || '');
}
function enrolled() {
	for (let id in (fs.lsdir(base) || [])) {
		if (!match(id, /^[a-f0-9]{12}$/)) continue;
		let dir = base + '/' + id;
		if (fs.lstat(dir)?.type != 'directory') continue;
		if (fs.lstat(dir + '/enabled')?.type == 'file') return true;
	}
	return false;
}
function pollDisabled() {
	try { return !!fs.lstat(base + '/poll-disabled'); } catch (e) { return false; }
}
function service(action) {
	if (!fs.access('/etc/init.d/easywrt-aps', 'x')) return;
	system(['/etc/init.d/easywrt-aps', action]);
}
function reconcile() {
	if (!enrolled()) {
		service('stop');
		service('disable');
		return;
	}
	if (pollDisabled()) return;
	service('enable');
	service('start');
}
function clear(id) {
	let dir = base + '/' + id;
	for (let key in files) fs.unlink(dir + '/' + key);
	fs.unlink(cache + '/' + id + '.json');
	let bdir = backupDir(id);
	for (let f in (fs.lsdir(bdir) || [])) fs.unlink(bdir + '/' + f);
	fs.rmdir(bdir);
	return fs.rmdir(dir);
}
function prepare(req) {
	const a = req.args, name = trim(a.name || '') || a.address, port = a.port;
	if (!name || length(name) > 64 || match(name, /[[:cntrl:]]/) || !address(a.address || '') ||
	    type(port) != 'int' || port < 1 || port > 65535) return { error: 'invalid' };
	if (!ready()) return { error: 'dependencies' };
	const mac = a.mac || lookup(a.address), id = idof(mac);
	if (!id) return { error: a.mac ? 'invalid' : 'mac' };
	if (!ensureBase()) return { error: 'write' };
	const dir = base + '/' + id;
	for (let other in (fs.lsdir(base) || [])) {
		if (other != id && read(base + '/' + other, 'address') == a.address && +read(base + '/' + other, 'port') == port)
			return { error: 'duplicate' };
	}
	if (!fs.access(dir)) {
		if (length(fs.lsdir(base)) >= 32) return { error: 'limit' };
		if (!fs.mkdir(dir, 0700)) return { error: 'write' };
		if (system(`/usr/bin/ssh-keygen -q -t ed25519 -N '' -C ${shq('easywrt-' + id)} -f ${shq(dir + '/key')} </dev/null >/dev/null 2>&1`) != 0) {
			clear(id);
			return { error: 'keygen' };
		}
	}
	if (fs.lstat(dir)?.type != 'directory') return { error: 'adopted' };
	if (fs.access(dir + '/enabled')) {
		if (name !== read(dir, 'name') || a.address !== read(dir, 'address') || port !== +read(dir, 'port'))
			return { error: 'adopted' };
		let update = script(id, 'enroll', null, a.updates, a.chanai, a.manage);
		return update ? { command: update, paired: true } : { error: 'key' };
	}
	let proof = read(dir, 'proof');
	if (!match(proof, /^[0-9a-f]{32}$/) || read(dir, 'address') !== a.address || +read(dir, 'port') !== port) {
		let random = fs.readfile('/dev/urandom', 16);
		if (length(random) != 16) return { error: 'keygen' };
		proof = hexenc(random);
		if (!put(dir, 'proof', proof)) return { error: 'write' };
	}
	if (!put(dir, 'name', name) || !put(dir, 'address', a.address) || !put(dir, 'port', '' + port)) return { error: 'write' };
	let command = script(id, 'enroll', proof, false, a.chanai, a.manage);
	return command ? { mac, command, remove: script(id, 'revoke') } : { error: 'key' };
}
function confirm(req) {
	const id = idof(req.args.mac), dir = base + '/' + id;
	if (!id || fs.access(dir + '/enabled') || !match(read(dir, 'proof'), /^[0-9a-f]{32}$/)) return { error: 'pending' };
	if (!ready()) return { error: 'dependencies' };
	if (system(['/usr/libexec/easywrt-ap-poll', 'pair', id]) != 0) return { error: 'verify' };
	fs.unlink(cache + '/' + id + '.json');
	const first = !enrolled();
	if (!put(dir, 'enabled', '1')) return { error: 'write' };
	fs.unlink(dir + '/proof');
	if (first) reconcile();
	// The poller may be in its slow idle sleep: fetch the new AP's first report now.
	else system('/usr/libexec/easywrt-ap-poll cycle >/dev/null 2>&1 &');
	return { ok: true };
}
function upgrade(req) {
	const a = req.args, id = idof(a.mac), version = /^([0-9]{2}\.[0-9]{2})\.([0-9]{1,3})$/;
	let before = match(a.current || '', version), after = match(a.target || '', version);
	if (!id || !before || !after || before[1] !== after[1] || +after[2] <= +before[2]) return { error: 'version' };
	let state = list(), ap = filter(state.aps, p => p.id === id)[0];
	if (!state.ready || !ap?.online || ap.version !== a.current || !(ap.upgrade in ['ready', 'failed']))
		return { error: 'unavailable' };
	if (system(['/usr/libexec/easywrt-ap-poll', 'upgrade', id, a.current, a.target]) != 0) return { error: 'ssh' };
	return { ok: true };
}
function revoke(req) {
	let id = idof(req.args.mac), cmd = id && script(id, 'revoke');
	return cmd ? { remove: cmd } : { error: 'unknown' };
}
function channel(req, write) {
	let a = req.args, id = idof(a.mac), cmd = a.action;
	if (!id || !length(filter(list().aps, ap => ap.id == id && ap.chanai))) return { error: 'unavailable' };
	if (write) {
		if (!(cmd in ['optimize', 'apply', 'dismiss']) || has_break(a.radio) || !match(a.radio || '', /^radio[0-9]{1,3}$/)) return { error: 'invalid' };
		cmd += ':' + a.radio;
		if (a.action != 'optimize') {
			if (has_break(a.plan_id) || !match(a.plan_id || '', /^radio[0-9]{1,3}-[0-9]{1,12}$/) || split(a.plan_id, '-')[0] != a.radio) return { error: 'invalid' };
			cmd += ':' + a.plan_id;
		}
	} else if (!(cmd in ['status', '24h', '7d'])) return { error: 'invalid' };
	if (has_break(cmd)) return { error: 'invalid' };
	let p = fs.popen('/usr/libexec/easywrt-ap-poll chanai ' + shq(id) + ' ' + shq(cmd), 'r');
	if (!p) return { error: 'ssh' };
	let raw = p.read('all');
	if (p.close() || !raw || length(raw) > 262144) return { error: 'ssh' };
	try {
		let reply = json(raw);
		if (type(reply) == 'object') return reply;
	} catch (e) {}
	return { error: 'malformed' };
}
function findAp(id) {
	let state = list();
	return { state, ap: filter(state.aps, p => p.id === id)[0] };
}
function ping(req) {
	let id = idof(req.args.mac);
	if (!id) return { error: 'invalid' };
	let ap = findAp(id).ap;
	if (!ap || !ap.address || !address(ap.address)) return { error: 'unavailable' };
	let p = fs.popen('/bin/ping -c 3 -W 1 ' + shq(ap.address), 'r');
	if (!p) return { error: 'ping' };
	let out = p.read('all');
	let rc = p.close();
	if (out == null) out = '';
	if (length(out) > 16384) out = substr(out, 0, 16384);
	return { ok: rc == 0, output: out };
}
function apLog(req) {
	let id = idof(req.args.mac);
	if (!id) return { error: 'invalid' };
	let ap = findAp(id).ap;
	if (!ap || !ap.online || !ap.manage) return { error: 'unavailable' };
	let raw = pollRead('manage ' + id + ' log', 140000);
	if (raw == null) return { error: 'ssh' };
	return { log: raw };
}
function reboot(req) {
	let id = idof(req.args.mac);
	if (!id) return { error: 'invalid' };
	if (req.args.confirm !== true) return { error: 'confirm' };
	let ap = findAp(id).ap;
	if (!ap || !ap.online || !ap.manage) return { error: 'unavailable' };
	let raw = pollRead('manage ' + id + ' reboot', 64);
	if (!raw || trim(raw) != 'STARTED') return { error: 'ssh' };
	return { ok: true };
}
function backup(req) {
	let id = idof(req.args.mac);
	if (!id) return { error: 'invalid' };
	let ap = findAp(id).ap;
	if (!ap || !ap.online || !ap.manage) return { error: 'unavailable' };
	let raw = pollRead('manage ' + id + ' backup', 65536);
	if (!raw || length(raw) > 65536 || index(raw, '\x00') >= 0 || index(raw, 'config wifi-device') < 0)
		return { error: 'ssh' };
	let ts = storeBackup(id, raw);
	return ts ? { ok: true, backup: { ts, size: length(raw) } } : { error: 'save' };
}
function backups(req) {
	let id = idof(req.args.mac);
	if (!id || fs.lstat(base + '/' + id)?.type != 'directory') return { error: 'unknown' };
	return { backups: listBackups(id) };
}
function rollback(req) {
	let a = req.args, id = idof(a.mac);
	if (!id) return { error: 'invalid' };
	if (a.confirm !== true) return { error: 'confirm' };
	let ts = type(a.ts) == 'int' ? '' + a.ts : a.ts;
	if (type(ts) != 'string' || has_break(ts) || !match(ts, /^[0-9]{9,12}$/)) return { error: 'invalid' };
	let file = backupDir(id) + '/' + ts + '.conf';
	let st = fs.lstat(file);
	if (!st || st.type != 'file' || st.size <= 0 || st.size > 65536) return { error: 'not_found' };
	let ap = findAp(id).ap;
	if (!ap || !ap.online || !ap.manage) return { error: 'unavailable' };
	let raw = pollRead('manage ' + id + ' rollback ' + file, 64);
	if (!raw || trim(raw) != 'OK') return { error: 'ssh' };
	fs.unlink(base + '/' + id + '/pending-deploy.json');
	return { ok: true };
}
function kickClient(req) {
	let a = req.args || {}, id = idof(a.mac), client = a.client;
	if (!id || type(client) != 'string' || has_break(client) || !match(client, /^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/) ||
	    lc(client) == '00:00:00:00:00:00' || lc(client) == 'ff:ff:ff:ff:ff:ff')
		return { error: 'invalid' };
	let ap = findAp(id).ap;
	if (!ap || ap.pending || !ap.online || !ap.manage) return { error: 'unavailable' };
	if ((ap.ctl || 1) < 2) return { error: 'helper_upgrade', ctl: ap.ctl || 1, required: 2 };
	let raw = pollRead('manage ' + id + ' kick ' + lc(client), 64);
	if (!raw) return { error: 'ssh' };
	let res = trim(raw);
	if (res == 'KICKED') {
		let cachePath = cache + '/' + id + '.json';
		let cached = readJson(cachePath, null);
		if (cached && type(cached.clients) == 'array') {
			let target = lc(client);
			cached.clients = filter(cached.clients, c => type(c) != 'object' || lc(c.mac || '') != target);
			writeJson(cachePath, cached);
		}
		return { ok: true, kicked: true };
	}
	if (res == 'NOT_FOUND') return { ok: false, error: 'not_found' };
	return { error: 'ssh' };
}
function resolveTargets(a) {
	let defs = [], defIds = [];
	for (let id in (type(a.defs) == 'array' ? a.defs : [])) {
		if (type(id) != 'string' || has_break(id) || !match(id, /^[a-z0-9_]{1,16}$/)) return { error: 'invalid' };
		if (index(defIds, id) >= 0) continue;
		let d = filter(wifiAll(), x => x.id == id)[0];
		if (!d) return { error: 'not_found' };
		push(defIds, id); push(defs, d);
	}
	if (!length(defs)) return { error: 'invalid' };
	if (length(defs) > 16) return { error: 'limit' };
	let ids = [], state = list();
	for (let m in (type(a.aps) == 'array' ? a.aps : [])) {
		let id = idof(m) || (type(m) == 'string' && !has_break(m) && match(m, /^[a-f0-9]{12}$/) ? m : null);
		if (!id) return { error: 'invalid' };
		if (!filter(state.aps, p => p.id === id)[0]) return { error: 'not_found' };
		if (index(ids, id) < 0) push(ids, id);
	}
	let groupIds = [], groups = groupsAll();
	for (let gid in (type(a.groups) == 'array' ? a.groups : [])) {
		if (type(gid) != 'string' || has_break(gid) || !match(gid, /^[a-z0-9_]{1,16}$/)) return { error: 'invalid' };
		let g = filter(groups, x => x.id == gid)[0];
		if (!g) return { error: 'not_found' };
		if (index(groupIds, gid) < 0) push(groupIds, gid);
		for (let m in g.members) if (index(ids, m) < 0) push(ids, m);
	}
	if (!length(ids)) return { error: 'invalid' };
	if (length(ids) > 32) return { error: 'limit' };
	let targets = [];
	for (let id in ids) {
		let ap = filter(state.aps, p => p.id === id)[0];
		if (!ap) {
			push(targets, { id, mac: uc(join(':', match(id, /../g))), name: id, missing: true, eligible: false,
				reason: 'not_found', definitions: [], sections: [], changes: { added: [], changed: [], removed: [] }, warnings: [] });
			continue;
		}
		let ctl = ap.manage ? (ap.ctl || 1) : 0;
		let radios = type(ap.radios) == 'array' ? ap.radios : [];
		let radioBands = {};
		for (let r in radios) if (r.band) radioBands[r.band] = true;
		let sections = [], defsOut = [], warnings = [];
		for (let d in defs) {
			let bands = [];
			for (let b in d.bands) if (!length(radios) || radioBands[b]) push(bands, b);
			if (!length(bands) && length(radios)) push(warnings, 'band:' + d.id);
			push(defsOut, { id: d.id, name: d.name, ssid: d.ssid, encryption: d.encryption, network: d.network, bands,
				isolate: d.isolate === true, ieee80211k: d.ieee80211k === true, bss_transition: d.bss_transition === true });
			for (let b in bands) push(sections, { section: 'ew_' + d.id + '_' + b, def: d.id, band: b,
				ssid: d.ssid, encryption: d.encryption, network: d.network,
				isolate: d.isolate === true, ieee80211k: d.ieee80211k === true, bss_transition: d.bss_transition === true });
		}
		let needsV2 = false;
		let deployed = readJson(base + '/' + id + '/deployed.json', null);
		let prev = deployed && type(deployed.sections) == 'array' ? deployed.sections : [];
		let prevMap = {};
		for (let s in prev) if (type(s.section) == 'string') prevMap[s.section] = s;
		let added = [], changed = [];
		for (let s in sections) {
			let p = prevMap[s.section];
			// Older helpers must reject explicit clears, not silently keep stale options.
			s.options = filter(['isolate', 'ieee80211k', 'bss_transition'], k => s[k] || p?.[k] === true);
			if (length(s.options)) needsV2 = true;
			if (!p) push(added, s.section);
			else if (p.ssid != s.ssid || p.encryption != s.encryption || p.network != s.network ||
				(p.isolate === true) != s.isolate || (p.ieee80211k === true) != s.ieee80211k ||
				(p.bss_transition === true) != s.bss_transition) push(changed, s.section);
		}
		let eligible = ap.source == 'native' && !ap.pending && ap.online && ap.manage === true && (!needsV2 || ctl >= 2);
		let reason = eligible ? '' : ap.pending ? 'pending' : ap.source != 'native' ? 'not_adopted' : !ap.online ? 'offline' : !ap.manage ? 'permission' : 'helper_upgrade';
		if (!length(radios) && eligible) push(warnings, 'radios');
		push(targets, { id, mac: ap.mac, name: ap.name || ap.address || ap.mac, address: ap.address,
			eligible, reason, online: !!ap.online, pending: !!ap.pending, source: ap.source,
			ctl,
			definitions: defsOut, sections, changes: { added, changed }, warnings,
			deployed: deployed ? deployed.ts : null });
	}
	return { defs, defIds, groupIds, targets };
}
function deployPreview(req) {
	let r = resolveTargets(req.args || {});
	if (r.error) return r;
	return { ok: true, plan: { definitions: map(r.defs, publicWifi), targets: r.targets },
		eligible: length(filter(r.targets, t => t.eligible)), total: length(r.targets) };
}
function nowMs() {
	let c = clock();
	return c[0] * 1000 + int(c[1] / 1000000);
}
function keepSettleMs() {
	let raw = getenv('EASYWRT_AP_KEEP_SETTLE');
	if (type(raw) == 'string' && match(raw, /^[0-9]{1,2}(\.[0-9]{1,3})?$/)) {
		let ms = int(+raw * 1000);
		if (ms >= 0 && ms <= 12000) return ms;
	}
	return 6000;
}
function sectionRecord(s) {
	let rec = { section: s.section, def: s.def, band: s.band,
		ssid: s.ssid, encryption: s.encryption, network: s.network };
	if (s.isolate === true) rec.isolate = true;
	if (s.ieee80211k === true) rec.ieee80211k = true;
	if (s.bss_transition === true) rec.bss_transition = true;
	return rec;
}
function recordDeployed(id, sections, deployment) {
	let previous = readJson(base + '/' + id + '/deployed.json', null);
	let merged = {};
	if (previous && type(previous.sections) == 'array')
		for (let s in previous.sections) if (type(s.section) == 'string') merged[s.section] = s;
	for (let s in sections) merged[s.section] = sectionRecord(s);
	let kept = [];
	for (let key in merged) push(kept, merged[key]);
	return writeJson(base + '/' + id + '/deployed.json', { ts: time(), sections: kept, deployment });
}
function deployApply(req) {
	let a = req.args || {};
	if (a.confirm !== true) return { error: 'confirm' };
	let r = resolveTargets(a);
	if (r.error) return r;
	// Timed deployments must return to the caller before starting another AP.
	if (length(r.targets) > 1 && length(filter(r.targets, t => t.eligible && t.ctl >= 2))) return { error: 'limit' };
	let keys = {};
	for (let d in r.defs) keys[d.id] = d;
	let settleMs = keepSettleMs();
	let results = [];
	for (let t in r.targets) {
		if (!t.eligible) {
			let res = { id: t.id, mac: t.mac, name: t.name, ok: false, error: t.reason || 'unavailable' };
			if (t.reason == 'helper_upgrade') { res.ctl = t.ctl || 1; res.required = 2; }
			push(results, res);
			continue;
		}
		if (!length(t.sections)) {
			push(results, { id: t.id, mac: t.mac, name: t.name, ok: false, error: 'no_bands' });
			continue;
		}
		let raw = pollRead('manage ' + t.id + ' backup', 65536);
		if (!raw || length(raw) > 65536 || index(raw, '\x00') >= 0 || index(raw, 'config wifi-device') < 0) {
			push(results, { id: t.id, mac: t.mac, name: t.name, ok: false, error: 'backup' });
			continue;
		}
		let ts = storeBackup(t.id, raw);
		if (!ts) {
			push(results, { id: t.id, mac: t.mac, name: t.name, ok: false, error: 'save' });
			continue;
		}
		let lines = ['EASYWRT-WIFI 1'];
		let needsV2 = false;
		for (let s in t.sections) {
			let d = keys[s.def];
			let key = (d.encryption == 'none' || d.encryption == 'owe') ? '' : (d.key || '');
			push(lines, join('\t', ['D', d.id, s.band, d.network, d.encryption, d.ssid, key]));
			for (let opt in s.options) {
				needsV2 = true;
				push(lines, join('\t', ['O', d.id, s.band, opt, s[opt] ? '1' : '0']));
			}
		}
		let payload = join('\n', lines) + '\n';
		if (length(payload) > 8192) {
			push(results, { id: t.id, mac: t.mac, name: t.name, ok: false, error: 'too_large', backup: ts });
			continue;
		}
		if (!ensureCache()) {
			push(results, { id: t.id, mac: t.mac, name: t.name, ok: false, error: 'save', backup: ts });
			continue;
		}
		let uuid = '';
		try { uuid = trim(fs.readfile('/proc/sys/kernel/random/uuid', 64) || ''); } catch (e) {}
		if (has_break(uuid) || !match(uuid, /^[a-f0-9-]{36}$/)) uuid = time() + '-' + t.id;
		let tmp = cache + '/.req-' + uuid;
		if (!writePrivate(tmp, payload)) {
			push(results, { id: t.id, mac: t.mac, name: t.name, ok: false, error: 'save', backup: ts });
			continue;
		}
		let out = pollRead('manage ' + t.id + ' apply ' + tmp, 1024);
		fs.unlink(tmp);
		let reply = out && match(trim(out), /^OK [0-9]+ [0-9]+( ([a-f0-9]{64}))?$/);
		if (!reply || (t.ctl >= 2 && !reply[2])) {
			let res = { id: t.id, mac: t.mac, name: t.name, ok: false, error: 'apply', backup: ts };
			if (needsV2 && t.ctl >= 2) res.helper_refresh = true;
			push(results, res);
			continue;
		}
		let ctl = t.ctl || 1;
		if (ctl >= 2) {
			let staged = map(t.sections, sectionRecord);
			let deployment = reply[2];
			if (!writeJson(base + '/' + t.id + '/pending-deploy.json', {
				deployment, ts: time(),
				applied_ms: nowMs(),
				backup: ts,
				sections: staged
			})) {
				push(results, { id: t.id, mac: t.mac, name: t.name, ok: false, error: 'save', backup: ts });
				continue;
			}
			push(results, { id: t.id, mac: t.mac, name: t.name, ok: true, pending_confirm: true, deployment,
				ctl, settle: settleMs / 1000, backup: ts, result: trim(out) });
			continue;
		}
		recordDeployed(t.id, t.sections);
		fs.unlink(base + '/' + t.id + '/pending-deploy.json');
		push(results, { id: t.id, mac: t.mac, name: t.name, ok: true, ctl, backup: ts, result: trim(out) });
	}
	let failed = length(filter(results, x => !x.ok));
	return { ok: failed == 0, results, failed };
}
function deployConfirm(req) {
	let id = idof((req.args || {}).mac);
	if (!id) return { error: 'invalid' };
	let ap = findAp(id).ap;
	if (!ap || ap.pending) return { error: 'unavailable' };
	let pendingPath = base + '/' + id + '/pending-deploy.json';
	let pending = readJson(pendingPath, null);
	if (ap.online && (!ap.manage || (ap.ctl || 1) < 2)) return { error: 'unavailable' };
	let deployment = req.args.deployment;
	if (type(deployment) != 'string' || has_break(deployment) || !match(deployment, /^[a-f0-9]{64}$/)) return { error: 'unavailable' };
	if (!pending && readJson(base + '/' + id + '/deployed.json', null)?.deployment === deployment)
		return { ok: true, confirmed: true };
	if (pending?.deployment !== deployment || type(pending.sections) != 'array') return { error: 'unavailable' };
	let settleMs = keepSettleMs();
	if (pending) {
		let appliedMs = type(pending.applied_ms) == 'int' ? pending.applied_ms
			: (type(pending.ts) == 'int' ? pending.ts * 1000 : null);
		if (appliedMs != null) {
			let elapsed = nowMs() - appliedMs;
			if (elapsed >= 95000) {
				fs.unlink(pendingPath);
				return { ok: false, error: 'keep' };
			}
			if (elapsed >= 0 && elapsed < settleMs) {
				sleep(settleMs - elapsed);
			}
		}
	}
	let keepOut = pollRead('manage ' + id + ' keep ' + deployment, 64);
	if (!keepOut || trim(keepOut) != 'KEPT')
		return { ok: false, error: 'keep' };
	if (readJson(pendingPath, null)?.deployment !== deployment) return { error: 'unavailable' };
	if (!recordDeployed(id, pending.sections, deployment)) return { error: 'save' };
	fs.unlink(pendingPath);
	return { ok: true, confirmed: true };
}
function remove(req) {
	let id = idof(req.args.mac);
	if (!id || !clear(id)) return { error: 'unknown' };
	if (!enrolled()) {
		service('stop');
		service('disable');
	}
	return { ok: true };
}
return { 'easywrt.aps': {
	list: { args: { light: false }, call: list },
	roams: { call: roams },
	prepare: { args: { mac: '', name: '', address: '', port: 0, updates: false, chanai: false, manage: false }, call: prepare },
	channel_read: { args: { mac: '', action: '' }, call: req => channel(req, false) },
	channel_write: { args: { mac: '', action: '', radio: '', plan_id: '' }, call: req => channel(req, true) },
	upgrade: { args: { mac: '', current: '', target: '' }, call: upgrade },
	confirm: { args: { mac: '' }, call: confirm },
	revoke: { args: { mac: '' }, call: revoke },
	remove: { args: { mac: '' }, call: remove },
	ping: { args: { mac: '' }, call: ping },
	log: { args: { mac: '' }, call: apLog },
	reboot: { args: { mac: '', confirm: false }, call: reboot },
	backup: { args: { mac: '' }, call: backup },
	backups: { args: { mac: '' }, call: backups },
	rollback: { args: { mac: '', ts: '', confirm: false }, call: rollback },
	kick_client: { args: { mac: '', client: '' }, call: kickClient },
	wifi_list: { call: wifiList },
	wifi_save: { args: { id: '', name: '', ssid: '', encryption: '', key: '', network: '', bands: [], isolate: false, ieee80211k: false, bss_transition: false }, call: wifiSave },
	wifi_remove: { args: { id: '' }, call: wifiRemove },
	groups_list: { call: groupsList },
	group_save: { args: { id: '', name: '', members: [] }, call: groupSave },
	group_remove: { args: { id: '' }, call: groupRemove },
	deploy_preview: { args: { defs: [], groups: [], aps: [] }, call: deployPreview },
	deploy_apply: { args: { defs: [], groups: [], aps: [], confirm: false }, call: deployApply },
	deploy_confirm: { args: { mac: '', deployment: '' }, call: deployConfirm }
} };
