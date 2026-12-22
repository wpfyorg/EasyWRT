'use strict';
import * as fs from 'fs';

const base = '/etc/easywrt-aps', cache = '/tmp/easywrt-aps';
const files = ['enabled', 'proof', 'known_hosts', 'host.pub', 'address', 'port', 'name', 'key.pub', 'key'];
function idof(mac) {
	if (!match(mac ?? '', /^[0-9a-fA-F][02468aAcCeE](:[0-9a-fA-F]{2}){5}$/) || mac == '00:00:00:00:00:00') return null;
	return lc(join('', split(mac, ':')));
}
function address(v) {
	let a = split(v, '.');
	if (length(a) != 4) return false;
	for (let n in a) if (!match(n, /^(0|[1-9][0-9]{0,2})$/) || +n > 255) return false;
	return a[0] == '10' || (a[0] == '192' && a[1] == '168') || (a[0] == '172' && +a[1] >= 16 && +a[1] <= 31);
}
function lookup(ip) {
	// A single ping populates ARP even when ICMP replies are disabled.
	system(`/bin/ping -c 1 -W 1 ${ip} >/dev/null 2>&1`);
	let mac;
	for (let line in split(fs.readfile('/proc/net/arp') || '', '\n')) {
		let row = split(line, /[ \t]+/);
		if (row[0] !== ip || row[2] !== '0x2' || !idof(row[3])) continue;
		if (mac && mac !== row[3]) return null;
		mac = row[3];
	}
	return mac;
}
function ready() {
	return !!fs.access('/usr/bin/ssh-keygen', 'x') && system('/usr/bin/ssh -V 2>&1 | grep -q ^OpenSSH_') == 0;
}
function read(dir, key) { return trim(fs.readfile(dir + '/' + key, 2048) || ''); }
function put(dir, key, value) {
	return fs.writefile(dir + '/' + key, value + '\n') == length(value) + 1;
}
function list() {
	let aps = [];
	for (let id in (fs.lsdir(base) || [])) {
		let dir = base + '/' + id;
		if (!match(id, /^[a-f0-9]{12}$/) || fs.lstat(dir)?.type != 'directory') continue;
		let mac = uc(join(':', map(match(id, /../g), m => m[0])));
		let ap = { id, mac, name: read(dir, 'name') || mac, address: read(dir, 'address'),
			port: +read(dir, 'port'), source: 'native', pending: !fs.access(dir + '/enabled'), online: false, clients: [], ports: [] };
		if (!ap.pending) {
			ap.error = 'waiting';
			try {
				let raw = fs.readfile(cache + '/' + id + '.json', 262144);
				let r = raw ? json(raw) : null;
				if (r && type(r.ts) == 'int' && r.ts <= time() + 5 && time() - r.ts < 90 && type(r.clients) == 'array') {
					ap.online = r.online === true;
					ap.error = ap.online ? '' : (r.error || 'offline');
					ap.clients = ap.online ? r.clients : [];
					if (ap.online && type(r.ports) == 'array') {
						ap.ports = r.ports;
						if (r.uplink?.confirmed === true) ap.uplink = r.uplink;
					}
				} else if (r) ap.error = 'stale';
			} catch (e) { ap.error = 'invalid'; }
		}
		push(aps, ap);
	}
	return { aps, ready: ready() };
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
function script(id, kind, proof) {
	let pub = split(read(base + '/' + id, 'key.pub'), ' ');
	if (pub[0] != 'ssh-ed25519' || !match(pub[1] || '', /^AAAA[A-Za-z0-9+\/=]{64}$/)) return null;
	let template = fs.readfile('/usr/share/easywrt/ap-' + kind + '.sh');
	if (!template) return null;
	template = replace(replace(template, '@PUBLIC@', 'ssh-ed25519 ' + pub[1]), '@ID@', id);
	return replace(template, '@PROOF@', proof || '');
}
function clear(id) {
	let dir = base + '/' + id;
	for (let key in files) fs.unlink(dir + '/' + key);
	fs.unlink(cache + '/' + id + '.json');
	return fs.rmdir(dir);
}
function prepare(req) {
	const a = req.args, name = trim(a.name || '') || a.address, port = a.port;
	if (!name || length(name) > 64 || match(name, /[[:cntrl:]]/) || !address(a.address || '') ||
	    type(port) != 'int' || port < 1 || port > 65535) return { error: 'invalid' };
	if (!ready()) return { error: 'dependencies' };
	const mac = a.mac || lookup(a.address), id = idof(mac);
	if (!id) return { error: a.mac ? 'invalid' : 'mac' };
	if (!fs.access(base) && !fs.mkdir(base, 0700)) return { error: 'write' };
	if (fs.lstat(base)?.type != 'directory' || !fs.chmod(base, 0700)) return { error: 'write' };
	const dir = base + '/' + id;
	for (let other in (fs.lsdir(base) || [])) {
		if (other != id && read(base + '/' + other, 'address') == a.address && +read(base + '/' + other, 'port') == port)
			return { error: 'duplicate' };
	}
	if (!fs.access(dir)) {
		if (length(fs.lsdir(base)) >= 32) return { error: 'limit' };
		if (!fs.mkdir(dir, 0700)) return { error: 'write' };
		if (system(`/usr/bin/ssh-keygen -q -t ed25519 -N '' -C easywrt-${id} -f ${dir}/key </dev/null >/dev/null 2>&1`) != 0) {
			clear(id);
			return { error: 'keygen' };
		}
	}
	if (fs.lstat(dir)?.type != 'directory') return { error: 'adopted' };
	if (fs.access(dir + '/enabled')) {
		if (name !== read(dir, 'name') || a.address !== read(dir, 'address') || port !== +read(dir, 'port'))
			return { error: 'adopted' };
		let update = script(id, 'enroll');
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
	let command = script(id, 'enroll', proof);
	return command ? { mac, command, remove: script(id, 'revoke') } : { error: 'key' };
}
function confirm(req) {
	const id = idof(req.args.mac), dir = base + '/' + id;
	if (!id || fs.access(dir + '/enabled') || !match(read(dir, 'proof'), /^[0-9a-f]{32}$/)) return { error: 'pending' };
	if (!ready()) return { error: 'dependencies' };
	if (system(['/usr/libexec/easywrt-ap-poll', 'pair', id]) != 0) return { error: 'verify' };
	fs.unlink(cache + '/' + id + '.json');
	if (!put(dir, 'enabled', '1')) return { error: 'write' };
	fs.unlink(dir + '/proof');
	return { ok: true };
}
function revoke(req) {
	let id = idof(req.args.mac), cmd = id && script(id, 'revoke');
	return cmd ? { remove: cmd } : { error: 'unknown' };
}
function remove(req) {
	let id = idof(req.args.mac);
	return id && clear(id) ? { ok: true } : { error: 'unknown' };
}
return { 'easywrt.aps': {
	list: { call: list },
	roams: { call: roams },
	prepare: { args: { mac: '', name: '', address: '', port: 0 }, call: prepare },
	confirm: { args: { mac: '' }, call: confirm },
	revoke: { args: { mac: '' }, call: revoke },
	remove: { args: { mac: '' }, call: remove }
} };
