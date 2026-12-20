// adblock-fast's pause is a synchronous stop/sleep/start, not a switch.
// For dnsmasq.servers only, suspend its generated rules until resumed or
// regenerated. Keep the inode (ujail bind mount); SIGHUP rereads --servers-file.
// Never stop a resolver, change UCI or touch the package's own caches.
const fs = require('fs');
const fast = 'adblock-fast', https = 'https-dns-proxy';
const file = '/var/run/adblock-fast/dnsmasq.servers';
const saved = file + '.easywrt';

function list(v) { return type(v) == 'array' ? v : (v ? [v] : []); }
function running(service) {
	return length(filter(values(service?.instances || {}), (i) => i.running === true));
}

function identify(c, services) {
	let dns = [], ports = [];
	c.foreach('dhcp', 'dnsmasq', (s) => push(dns, s));
	let d = dns[0], a = c.get_all(fast, 'config');
	if (length(dns) != 1 || (d.port || '53') != '53' || d.serversfile != file ||
	    a?.enabled != '1' || a.dns != 'dnsmasq.servers' || a.force_dns != '0' ||
	    running(services.adguardhome) || running(services.AdGuardHome)) return null;
	let servers = list(d.server), proxy = running(services.dnsproxy), doh = running(services[https]);
	if (!length(servers))
		return !proxy && !doh && (d.noresolv ?? '0') == '0' ? fast : null;
	if (d.noresolv != '1' || (proxy && doh)) return null;
	let addresses = list(c.get('dnsproxy', 'global', 'listen_addr'));
	if (proxy == 1 && c.get('dnsproxy', 'global', 'enabled') == '1' &&
	    index(list(c.get('dnsproxy', 'global', 'listen_port')), '5354') >= 0 &&
	    !length(filter(servers, (s) => !match(s, /^(127\.0\.0\.1|::1)#5354$/) ||
	        index(addresses, split(s, '#')[0]) < 0)))
		return 'dnsproxy';
	if (!doh || c.get(https, 'config', 'dnsmasq_config_update') != '*') return null;
	c.foreach(https, https, (s) => {
		if (s.enabled != '0' && s.listen_port)
			push(ports, (s.listen_addr || c.get(https, 'config', 'listen_addr') || '127.0.0.1') + '#' + s.listen_port);
	});
	return doh == length(ports) && length(ports) == length(servers) &&
		!length(filter(ports, (s) => !match(s, /^(127\.0\.0\.1|::1)#[0-9]+$/) || index(servers, s) < 0)) &&
		!length(filter(servers, (s) => index(ports, s) < 0)) ? https : null;
}

function regular(path) {
	let st = fs.lstat(path);
	return st?.type == 'file' && st.nlink == 1 && st.uid == 0 ? st : null;
}

function change(bus, instance, enabled) {
	// Reject mixed files: only generated negative answers and allow exceptions.
	let src = enabled ? saved : file;
	if (system("/bin/grep -Evq '^server=/[[:alnum:]_.-]+/#?$' " + src) != 1 ||
	    system("/bin/grep -Eq '^server=/[[:alnum:]_.-]+/$' " + src) != 0)
		return { error: 'unsupported' };
	if (!enabled && system('umask 077; set -C; /bin/cat ' + file + ' > ' + saved) != 0)
		return { error: 'failed' };
	let size = regular(saved)?.size;
	if (!size || (!enabled && regular(file)?.size != size)) return { error: 'failed' };
	let restore = '/bin/cat ' + saved + ' > ' + file;
	let success = system(enabled ? restore : ': > ' + file) == 0 &&
		regular(file)?.size == (enabled ? size : 0);
	let signal = () => {
		bus.call('service', 'signal', { name: 'dnsmasq', instance, signal: 1 });
		return bus.error() == null;
	};
	if (!success || !signal()) {
		if (system(enabled ? ': > ' + file : restore) == 0 && signal() && !enabled)
			fs.unlink(saved);
		return { error: 'failed' };
	}
	if (enabled) fs.unlink(saved);
	return { ok: true };
}

function inspect(bus, action, enabled) {
	let services = bus.call('service', 'list', {});
	let profile = services && identify(require('uci').cursor(), services);
	let data = services?.[fast]?.data, instances = services?.dnsmasq?.instances || {};
	let live = regular(file), backup = regular(saved);
	let state = { profile: profile || 'none', enabled: null, available: false };
	if (profile && data?.status == 'statusSuccess' && data.dns == 'dnsmasq.servers' &&
	    data.outputFile == file && !length(data.errors || []) && length(keys(instances)) == 1 &&
	    running(services.dnsmasq) && live && fs.access('/etc/init.d/adblock-fast', 'x') &&
	    fs.access('/bin/grep', 'x') && fs.access('/bin/cat', 'x')) {
		if (live.size && !fs.lstat(saved)) state.enabled = true;
		else if (!live.size && backup?.size) state.enabled = false;
		state.available = state.enabled != null;
	}
	if (action == 'engine') return state;
	if (!state.available) return { error: 'unavailable' };
	if (state.enabled === enabled) return { ok: true };
	return change(bus, keys(instances)[0], enabled);
}

export function blocking(action, enabled) {
	if (action != 'engine' && (action != 'toggle' || type(enabled) != 'bool'))
		return { error: 'invalid' };
	let locks = [], bus, result = { error: 'unavailable' };
	try {
		for (let name in [fast, 'dnsmasq']) {
			let lock = fs.open('/var/lock/procd_' + name + '.lock', 'a');
			if (!lock) break;
			if (!lock.lock('xn')) { lock.close(); break; }
			push(locks, lock);
		}
		if (length(locks) != 2) result = { error: 'busy' };
		else {
			bus = require('ubus').connect();
			if (bus) result = inspect(bus, action, enabled);
		}
	} catch (e) { result = { error: 'unavailable' }; }
	if (bus) bus.disconnect();
	for (let lock in locks) lock.close();
	return result;
};
