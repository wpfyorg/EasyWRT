#!/usr/bin/ucode
import { readfile } from 'fs';

function macaddr(s) {
	return match(s ?? '', /^[0-9a-fA-F][02468aAcCeE](:[0-9a-fA-F]{2}){5}$/) && s != '00:00:00:00:00:00' ? uc(s) : null;
}
function counter(s) {
	return match(s, /^[0-9]{1,20}$/) ? +s : null;
}

// G names the unique default route interface and its resolved gateway.
// F is a dynamic FDB hit for that exact MAC on that bridge, not a
// guess based on carrier, traffic or the number of associated peers.
function network(lines, report) {
	let gateway, bridge, learned, ambiguous = false, links = {};
	for (let line in lines) {
		if (line == 'AI') { report.chanai = true; continue; }
		let a = split(line, ' '), tag = a[0], device = a[1];
		if (tag == 'V' && length(a) == 5 && match(device, /^[0-9]{2}\.[0-9]{2}\.[0-9]{1,3}$/) &&
		    match(a[2], /^(readonly|ready|running|failed)$/) && match(a[3], /^[a-z0-9_-]+\/[a-z0-9_-]+$/) &&
		    match(a[4], /^[a-zA-Z0-9,._+-]{1,128}$/)) {
			report.version = device;
			report.upgrade = a[2];
			report.target = a[3];
			report.board = a[4];
			continue;
		}
		if (!match(device ?? '', /^[a-zA-Z0-9_.-]{1,15}$/)) continue;
		if (tag == 'P' && length(a) == 8 && match(a[2], /^[01]$/)) {
			let up = a[2] == '1', speed = counter(a[3]);
			push(report.ports, { device, label: device, up,
				speed: up && speed > 0 ? speed : null,
				duplex: up && match(a[4], /^(full|half)$/) ? a[4] : null,
				rx_bytes: counter(a[5]), tx_bytes: counter(a[6]), mac: macaddr(a[7]) });
			if (up) links[device] = { kind: 'ethernet' };
		} else if (tag == 'G') {
			if (bridge) ambiguous = true;
			bridge = device;
			gateway = macaddr(a[2]);
		} else if (tag == 'F') {
			if (learned && learned != device) ambiguous = true;
			learned = device;
		} else if ((tag == 'W' || tag == 'M') && macaddr(a[2])) {
			if (!links[device]) links[device] = { kind: tag == 'W' ? 'wifi' : 'mesh', peers: [] };
			if (links[device].peers) push(links[device].peers, macaddr(a[2]));
		}
	}
	let device = learned || bridge, link = device && links[device];
	if (ambiguous || !gateway || !link || (learned && links[bridge])) return;
	let peer = gateway;
	if (link.kind == 'wifi') {
		if (length(link.peers) != 1) return;
		peer = link.peers[0];
	} else if (link.kind == 'mesh' && index(link.peers, gateway) < 0) {
		// A bridged gateway MAC can differ from the adjacent mesh radio.
		if (!learned || length(link.peers) != 1) return;
		peer = link.peers[0];
	}
	report.uplink = { device, kind: link.kind, peer, confirmed: true };
}

function parseStats(line, report) {
	let a = split(line, ' ');
	if (length(a) != 11 || a[0] != 'S' || !match(a[1], /^[0-9]{1,12}$/) ||
	    !match(a[2], /^[0-9]{1,12}$/) || !match(a[3], /^[0-9]{1,12}$/) ||
	    !match(a[4], /^[0-9]+(\.[0-9]+)?$/) || !match(a[5], /^[0-9]+(\.[0-9]+)?$/) ||
	    !match(a[6], /^[0-9]+(\.[0-9]+)?$/) ||
	    !match(a[7], /^[0-9]{1,12}$/) || !match(a[8], /^[0-9]{1,12}$/) ||
	    !match(a[9], /^[0-9]{1,12}$/) || !match(a[10], /^[0-9]{1,12}$/)) return;
	report.stats = {
		uptime: +a[1],
		memory: { total: +a[2] * 1024, available: +a[3] * 1024 },
		load: [ +a[4], +a[5], +a[6] ],
		root: { used: +a[7] * 1024, total: +a[8] * 1024 },
		tmp: { used: +a[9] * 1024, total: +a[10] * 1024 }
	};
}
function parseRadio(line, report) {
	let a = split(line, ' ');
	if (length(a) != 6 || a[0] != 'R' || !match(a[1], /^[a-zA-Z0-9_]{1,16}$/) ||
	    !(a[2] in { '2g': true, '5g': true, '6g': true, '-': true }) ||
	    !(a[3] == '-' || a[3] == 'auto' || (match(a[3], /^[0-9]{1,3}$/) && +a[3] >= 1 && +a[3] <= 255)) ||
	    !(a[4] == '-' || match(a[4], /^[A-Za-z0-9_-]{1,16}$/)) || !match(a[5], /^[01]$/)) return;
	if (type(report.radios) != 'array') report.radios = [];
	if (length(report.radios) >= 16) return;
	for (let r in report.radios) if (r.name == a[1]) return;
	push(report.radios, { name: a[1], band: a[2] == '-' ? null : a[2],
		channel: a[3] == '-' || a[3] == 'auto' ? null : +a[3], htmode: a[4] == '-' ? null : a[4],
		disabled: a[5] == '1', ssids: [] });
}
function parseIface(line, report) {
	let m = match(line, /^I ([a-zA-Z0-9_]{1,16}) ([01]) (.+)$/);
	if (!m || type(report.radios) != 'array') return;
	let ssid = m[3];
	if (length(ssid) > 32 || index(ssid, '\n') >= 0 || index(ssid, '\t') >= 0 || index(ssid, '\x00') >= 0) return;
	for (let r in report.radios) if (r.name == m[1]) {
		if (length(r.ssids) < 16) push(r.ssids, { ssid, disabled: m[2] == '1' });
		return;
	}
}
function metadata(lines, report) {
	let keep = [];
	for (let line in lines) {
		if (line == 'CTL 1') { report.manage = true; continue; }
		if (match(line, /^S /)) { parseStats(line, report); continue; }
		if (match(line, /^R /)) { parseRadio(line, report); continue; }
		if (match(line, /^I /)) { parseIface(line, report); continue; }
		push(keep, line);
	}
	return keep;
}
function parse(raw, report) {
	if (!raw || length(raw) > 262144 || index(raw, '\x00') >= 0)
		die('invalid report');
	let lines = split(raw, '\n');
	if (lines[-1] == '') pop(lines);
	lines = metadata(lines, report);
	let marker = index(lines, 'NET');
	if (marker >= 0) {
		network(slice(lines, marker + 1), report);
		splice(lines, marker);
	}
	if (length(lines) == 1 && lines[0] == 'EMPTY') return [];
	if (!length(lines) || length(lines) % 2) die('missing pair');

	let seen = {}, clients = [];
	for (let i = 0; i < length(lines); i += 2) {
		let status = json(lines[i]), reply = json(lines[i+1]);
		if (type(status) != 'object' || type(status.ssid) != 'string' ||
		    length(status.ssid) > 32 || type(status.channel) != 'int' ||
		    status.channel < 1 || status.channel > 255 ||
		    type(reply) != 'object' || type(reply.clients) != 'object')
			die('invalid radio');
		if (index(report.channels, status.channel) < 0) push(report.channels, status.channel);
		for (let addr, sta in reply.clients) {
			if (!match(addr, /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/) ||
			    type(sta) != 'object' || type(sta.assoc) != 'bool')
				die('invalid station');
			let mac = uc(addr);
			if (sta.assoc !== true || seen[mac]) continue;
			let signal = sta.signal ?? null;
			if (signal !== null && (type(signal) != 'int' || signal < -128 || signal > 0))
				die('invalid signal');
			let rate = sta.rate && type(sta.rate) == 'object' ? sta.rate : null;
			let rx = rate && type(rate.rx) == 'int' && rate.rx >= 0 && rate.rx <= 100000000 ? rate.rx : null;
			let tx = rate && type(rate.tx) == 'int' && rate.tx >= 0 && rate.tx <= 100000000 ? rate.tx : null;
			seen[mac] = true;
			let client = { mac, name: mac, ssid: status.ssid, channel: status.channel, signal };
			if (rx !== null) client.rx_rate = rx;
			if (tx !== null) client.tx_rate = tx;
			push(clients, client);
		}
	}
	return clients;
}

let report;
try {
	report = { ts: time(), online: true, ports: [], channels: [] };
	report.clients = parse(readfile(ARGV[0], 262145), report);
} catch (e) {
	report = { ts: time(), online: false, error: 'malformed', clients: [] };
}
let encoded = sprintf('%J\n', report);
if (length(encoded) > 262144)
	encoded = sprintf('%J\n', { ts: time(), online: false, error: 'oversize', clients: [] });
print(encoded);
