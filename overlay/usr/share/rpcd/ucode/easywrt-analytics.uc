// rpcd ucode plugin: optional analytics add-on.
// Markers live in /etc/easywrt-analytics and are never caller-supplied paths.
'use strict';
import * as fs from 'fs';
import * as geoip from 'cortex.geoip';
import * as regional from 'cortex.regional';

const dir = '/etc/easywrt-analytics';
const service = '/etc/init.d/easywrt-analytics';
const flags = [ 'events', 'regions', 'usb' ];
const allowedDays = [ 7, 30, 90 ];
const summaryDays = [ 1, 7, 30, 90 ];
const maxLookup = 256;
const stopWait = 5000;
const trafficDir = '/etc/easywrt/nlbwmon';
const trafficHelper = '/usr/libexec/easywrt-traffic-persist';
const watchdogInit = '/etc/init.d/easywrt-nlbwmon-watchdog';
const logreadBin = '/sbin/logread';
const uciBin = 'uci';
const jobHelper = '/usr/libexec/easywrt-analytics-job';
const ucodeBin = '/usr/bin/ucode';
const analyticsScript = '/usr/share/rpcd/ucode/easywrt-analytics.uc';
let seq = 0;
let bus;

function optional(name) {
	try {
		let load = loadstring("import * as mod from '" + name + "'; return mod;");
		if (type(load) != 'function') return null;
		let mod = load();
		return type(mod) == 'object' ? mod : null;
	} catch (e) { return null; }
}

function marker(name) { return dir + '/' + name + '.enabled'; }

function flag(name) {
	try { return fs.lstat(marker(name))?.type == 'file'; } catch (e) { return false; }
}

function retentionDays() {
	let mod = optional('cortex.analyticsstore');
	try {
		if (mod && type(mod.retentionDays) == 'function') {
			let d = mod.retentionDays();
			if (type(d) == 'int' && index(allowedDays, d) >= 0) return d;
		}
	} catch (e) {}
	return 90;
}

function snapshot() {
	return { events: flag('events'), regions: flag('regions'), usb: flag('usb'), days: retentionDays() };
}

function storedInfo(includeUsb) {
	let mod = optional('cortex.analyticsstore');
	try {
		if (mod && type(mod.usage) == 'function') {
			let u = mod.usage(includeUsb);
			return type(u) == 'object' && u ? u : null;
		}
	} catch (e) {}
	return null;
}

function ensureDir() {
	let st = fs.lstat(dir);
	if (!st) {
		fs.mkdir(dir, 0o700);
		st = fs.lstat(dir);
	}
	const owner = 0;
	if (!st || st.type != 'directory' || st.uid != owner) return false;
	if ((st.mode & 0o077) != 0) {
		if (!fs.chmod(dir, 0o700)) return false;
		st = fs.lstat(dir);
	}
	return !!st && st.type == 'directory' && st.uid == owner && (st.mode & 0o077) == 0;
}

// Private atomic marker update. Caller holds the configure lock.
function setFlag(name, on) {
	let path = marker(name);
	if (!on) {
		let st = fs.lstat(path);
		if (!st) return true;
		if (st.type != 'file') return false;
		return !!fs.unlink(path);
	}
	if (!ensureDir()) return false;
	let tmp = path + '.new.' + time() + '.' + (seq++);
	let f = fs.open(tmp, 'wx', 0o600);
	if (!f) return false;
	let data = '1\n';
	let ok = f.write(data) == length(data);
	if (ok) f.flush();
	f.close();
	if (!ok || !fs.chmod(tmp, 0o600)) { fs.unlink(tmp); return false; }
	let st = fs.lstat(path);
	if (st && (st.type != 'file' || st.nlink != 1)) { fs.unlink(tmp); return false; }
	if (!fs.rename(tmp, path)) { fs.unlink(tmp); return false; }
	return true;
}

function restore(old) {
	let ok = true;
	for (let name in flags)
		if (!setFlag(name, old[name])) ok = false;
	return ok;
}

function active(state) { return state.events || state.regions; }

function runService(state) {
	if (!fs.access(service, 'x')) return !active(state);
	if (active(state)) {
		if (system([service, 'enable']) != 0) return false;
		return system([service, 'restart']) == 0;
	}
	if (system([service, 'stop']) != 0) return false;
	return system([service, 'disable']) == 0;
}

// procd stop can return while a capture is still writing RAM.
function acquireSamplerLock() {
	let f = fs.open(dir + '/.sampler.lock', 'a', 0o600);
	if (!f) return null;
	for (let ms = 0; ms < stopWait; ms += 100) {
		if (f.lock('xn')) return f;
		sleep(100);
	}
	f.close();
	return null;
}

function serviceRunning() {
	try {
		let bus = require('ubus').connect();
		let svc = bus.call('service', 'list', { name: 'easywrt-analytics' })?.['easywrt-analytics'];
		let instances = svc?.instances || {};
		let out = false;
		for (let key in instances)
			if (instances[key]?.running === true) out = true;
		bus.disconnect();
		return out;
	} catch (e) { return false; }
}

function geoipAvailable() {
	try { return type(geoip.available) == 'function' && geoip.available() === true; }
	catch (e) { return false; }
}

function providersAvailable() {
	return type(geoip.providersAvailable) == 'function' && geoip.providersAvailable();
}

function usbReady() {
	let mod = optional('cortex.analyticsstore');
	if (!mod || type(mod.usbReady) != 'function') return false;
	try { return mod.usbReady() === true; } catch (e) { return false; }
}

function usbInfo() {
	let mod = optional('cortex.analyticsstore');
	if (!mod || type(mod.usbInfo) != 'function') return null;
	try {
		let info = mod.usbInfo();
		return type(info) == 'object' && info ? info : null;
	} catch (e) { return null; }
}

function commandOutput(command) {
	let p = null, out = '', rc = 1;
	try {
		p = fs.popen(command, 'r');
		if (p) {
			out = p.read('all') || '';
			rc = p.close();
			p = null;
		}
	} catch (e) { rc = 1; }
	try { if (p) p.close(); } catch (e) {}
	return { rc: rc, out: out };
}

function trafficLastRestart() {
	let res = commandOutput("'" + logreadBin + "' -e easywrt-nlbwmon-watchdog 2>/dev/null | tail -n 50");
	if (res.rc != 0) return null;
	let last = null;
	for (let line in split(res.out, '\n')) {
		if (length(line) > 1024) continue;
		if (!match(line, /easywrt-nlbwmon-watchdog:/)) continue;
		if (!match(line, /restarting service/)) continue;
		let stamp = match(line, /^([A-Z][a-z]{2} [A-Z][a-z]{2} [ 0-9][0-9] [0-9]{2}:[0-9]{2}:[0-9]{2} [0-9]{4}) /);
		if (stamp) last = stamp[1];
	}
	return last;
}

function trafficInfo() {
	let saved = commandOutput(uciBin + " -q get 'nlbwmon.@nlbwmon[0].database_directory' 2>/dev/null");
	let enabled = saved.rc == 0 && trim(saved.out) == trafficDir;
	let size = null, present = false;
	let st = null;
	try { st = fs.lstat(trafficDir); } catch (e) { st = null; }
	if (st && st.type == 'directory') {
		present = true;
		size = 0;
		try {
			for (let name in (fs.lsdir(trafficDir) || [])) {
				let f = fs.lstat(trafficDir + '/' + name);
				if (f && f.type == 'file') size += f.size;
			}
		} catch (e) {}
	}
	let watchdog = false;
	if (fs.access(watchdogInit, 'x')) watchdog = system([watchdogInit, 'running']) == 0;
	return {
		enabled: enabled,
		present: present,
		size: size,
		watchdog: watchdog,
		lastRestart: trafficLastRestart()
	};
}

function usbStatusInfo() {
	let mod = optional('cortex.analyticsstore');
	if (!mod || type(mod.usbStatus) != 'function') return null;
	try {
		let info = mod.usbStatus();
		return type(info) == 'object' && info ? info : null;
	} catch (e) { return null; }
}

function status() {
	let state = snapshot();
	let out = {
		events: state.events,
		regions: state.regions,
		usb: state.usb,
		days: state.days,
		driveApproved: false,
		geoip: geoipAvailable(),
		running: serviceRunning()
	};
	try {
		let mod = optional('cortex.analyticsstore');
		if (mod && type(mod.driveApproved) == 'function') out.driveApproved = mod.driveApproved() === true;
	} catch (e) {}
	let stored = storedInfo(state.usb);
	if (stored) out.stored = stored;
	if (providersAvailable()) out.providers = true;
	if (state.usb) {
		let full = usbStatusInfo();
		let info = full || usbInfo();
		out.usbReady = type(info?.ready) == 'bool' ? info.ready : usbReady();
		if (full && type(full.state) == 'string' && match(full.state, /^(ready|missing|unapproved|unusable)$/))
			out.usbState = full.state;
		if (info) {
			if (type(info.pending) == 'bool') out.pending = info.pending;
			if (type(info.saved) == 'int' && info.saved > 0) out.saved = info.saved;
		}
	}
	return out;
}

function trafficSwitch(req) {
	let on = req?.args?.on;
	if (type(on) != 'bool') return { error: 'invalid' };
	if (!fs.access(trafficHelper, 'x')) return { error: 'unavailable' };
	bus ??= require('ubus').connect(null, 130);
	const failure = { error: 'failed', detail: '' };
	return bus?.defer('file', 'exec', {
		command: trafficHelper, params: [ on ? 'enable' : 'disable' ]
	}, (rc, res) => {
		let result;
		if (!rc && res?.code === 0) {
			try {
				result = { traffic: trafficInfo() };
				if (match(res?.stdout ?? '', /RAM history not merged/))
					result.notice = 'ram_not_merged';
			} catch (e) {}
		}
		if (!result) {
			let detail = trim((res?.stderr ?? '') + (res?.stdout ?? ''));
			if (length(detail) > 400) detail = substr(detail, 0, 400);
			result = { error: 'failed', detail: detail };
		}
		req.reply(result);
	}) ?? failure;
}

function requested(args, base) {
	let next = { ...base }, supplied = false;
	for (let name in flags) {
		if (!exists(args, name) || args[name] == null) continue;
		if (type(args[name]) != 'bool') return null;
		supplied = true;
		next[name] = args[name];
	}
	if (exists(args, 'days') && args.days != null && args.days !== 0) {
		if (type(args.days) != 'int' || index(allowedDays, args.days) < 0) return null;
		supplied = true;
		next.days = args.days;
	}
	return supplied ? next : null;
}

function configureLocked(args) {
	let old = snapshot(), next = requested(args, old);
	if (!next) return { error: 'invalid' };
	// Turning USB storage on needs a mounted, helper-managed and approved volume.
	// Switching back checks the destination history, not the removed drive.
	if (next.usb && !old.usb && !usbReady()) return { error: 'usb' };
	let switching = next.usb !== old.usb, stopped = false, sampler = null;
	let daysChanged = next.days !== old.days;
	let lowering = daysChanged && next.days < old.days;
	let storeMod = optional('cortex.analyticsstore');
	let hadRetention = false;
	try {
		if (storeMod && type(storeMod.hasRetention) == 'function')
			hadRetention = storeMod.hasRetention() === true;
	} catch (e) {}
	let mergers = {};
	let mergeMods = [
		[ 'events', 'cortex.eventhistory' ],
		[ 'regions', 'cortex.regional' ],
		[ 'states', 'cortex.devicestate' ]
	];
	for (let item in mergeMods) {
		let mod = optional(item[1]);
		if (mod && type(mod.merge) == 'function') mergers[item[0]] = mod.merge;
	}
	function rollback(code, restart) {
		// Restore the markers before allowing any sampler to start.
		let restored = restore(old);
		if (switching && storeMod && type(storeMod.repin) == 'function') {
			try { storeMod.repin(); } catch (e) { restored = false; }
		}
		if (daysChanged) {
			try {
				if (hadRetention) {
					if (!storeMod || type(storeMod.setRetention) != 'function' ||
					    storeMod.setRetention(old.days) !== true) restored = false;
				} else {
					if (!storeMod || type(storeMod.removeRetention) != 'function' ||
					    storeMod.removeRetention() !== true) restored = false;
				}
			} catch (e) { restored = false; }
			let hstore = optional('cortex.historystore');
			if (hstore && type(hstore.retentionChanged) == 'function') {
				try { if (hstore.retentionChanged(old.days) !== true) restored = false; }
				catch (e) { restored = false; }
			}
		}
		if (sampler) { sampler.close(); sampler = null; }
		if (!restored || (restart && !runService(old))) return { error: 'rollback' };
		return { error: code };
	}
	try {
		if (switching || lowering) {
			if (active(old) || serviceRunning()) {
				if (system([service, 'stop']) != 0) return { error: 'service' };
				stopped = true;
			}
			sampler = acquireSamplerLock();
			if (!sampler) return rollback('service', stopped);
		}
		// Bring unsaved router copies back into RAM before comparing storage.
		if (switching || lowering) {
			let loaded = null;
			try {
				loaded = storeMod && type(storeMod.loadUnsaved) == 'function' ?
					storeMod.loadUnsaved(mergers) : { ok: true };
			} catch (e) { loaded = null; }
			if (!loaded || loaded.ok !== true) {
				let code = loaded && loaded.error == 'usb' ? 'usb' : 'storage';
				return rollback(code, stopped);
			}
		}
		// A storage switch must refuse a destination with different history.
		// Lowering the limit only merges and prunes the current target.
		if (switching) {
			let chk = null;
			try {
				chk = storeMod && type(storeMod.switchCheck) == 'function' ?
					storeMod.switchCheck(next.usb ? 'usb' : 'flash') : null;
			} catch (e) { chk = null; }
			if (!chk || chk.ok !== true) {
				let code = chk && (chk.error == 'conflict' || chk.error == 'usb') ? chk.error : 'storage';
				return rollback(code, stopped);
			}
		}
		for (let name in flags) {
			if (next[name] !== old[name] && !setFlag(name, next[name]))
				return rollback('write', stopped);
		}
		if (switching && storeMod && type(storeMod.repin) == 'function')
			storeMod.repin();
		if (daysChanged) {
			let ok = false;
			try { ok = storeMod && type(storeMod.setRetention) == 'function' && storeMod.setRetention(next.days) === true; }
			catch (e) { ok = false; }
			if (!ok) return rollback('write', stopped);
			let hstore = optional('cortex.historystore');
			if (hstore && type(hstore.retentionChanged) == 'function') {
				let hok = false;
				try { hok = hstore.retentionChanged(next.days) === true; } catch (e) { hok = false; }
				if (!hok) return rollback('write', stopped);
			}
			if (lowering) {
				// Load saved history into RAM while the sampler is stopped, so
				// history present only on flash is pruned too.
				let loaded = null;
				try {
					loaded = storeMod && type(storeMod.restore) == 'function' ?
						storeMod.restore(mergers) : null;
				} catch (e) { loaded = null; }
				if (!loaded || loaded.ok !== true) {
					let code = loaded && loaded.error == 'usb' ? 'usb' : 'storage';
					return rollback(code, stopped);
				}
				let jobs = [
					[ 'cortex.eventhistory', 'prune' ],
					[ 'cortex.regional', 'prune' ],
					[ 'cortex.devicestate', 'pruneHistory' ]
				];
				for (let item in jobs) {
					let mod = optional(item[0]);
					if (!mod || type(mod[item[1]]) != 'function') continue;
					let pruned = false;
					try { pruned = mod[item[1]]() === true; } catch (e) { pruned = false; }
					if (!pruned) return rollback('write', stopped);
				}
				let cp = null;
				try {
					cp = storeMod && type(storeMod.checkpoint) == 'function' ?
						storeMod.checkpoint(true) : null;
				} catch (e) { cp = null; }
				if (!cp || cp.ok !== true) {
					let code = cp && cp.error == 'usb' ? 'usb' : 'storage';
					return rollback(code, stopped);
				}
				let verified = null;
				try {
					verified = type(storeMod.verify) == 'function' ? storeMod.verify() : { ok: false };
				} catch (e) { verified = null; }
				if (!verified || verified.ok !== true) return rollback('storage', stopped);
			}
		}
		if (sampler) { sampler.close(); sampler = null; }
		if (!runService(next)) return rollback('service', true);
	} catch (e) {
		return rollback('write', true);
	}
	return status();
}

function configureSync(args) {
	if (!ensureDir()) return { error: 'write' };
	// Lock a separate file so checkpoint can lock the state directory during restart.
	let lock = fs.open(dir + '/.lock', 'a', 0o600);
	if (!lock) return { error: 'lock' };
	let locked = false;
	try { locked = lock.lock('xn'); } catch (e) { locked = false; }
	if (!locked) { lock.close(); return { error: 'lock' }; }
	let result;
	try { result = configureLocked(args); } catch (e) { result = { error: 'write' }; }
	lock.close();
	return result;
}

function replyLater(req, method, args, run) {
	let bus = null;
	try { bus = require('ubus').connect(null, 130); } catch (e) { bus = null; }
	if (type(req?.reply) != 'function' || !bus || type(bus.defer) != 'function' ||
	    !fs.access(jobHelper, 'x')) {
		if (bus) try { bus.disconnect(); } catch (e) {}
		return run();
	}
	let started = bus.defer('file', 'exec', { command: jobHelper, params: [ method, sprintf('%J', args) ] },
		(rc, res) => {
			let out = null;
			if (!rc && res?.code === 0) try { out = json(res.stdout); } catch (e) {}
			req.reply(out ?? { error: 'storage' });
			try { bus.disconnect(); } catch (e) {}
		});
	if (!started) {
		try { bus.disconnect(); } catch (e) {}
		return { error: 'busy' };
	}
	return started;
}

function configure(req) {
	let args = req?.args ?? {};
	if (!requested(args, snapshot())) return { error: 'invalid' };
	if (type(req?.reply) == 'function')
		return replyLater(req, 'configure', args, () => configureSync(args));
	return configureSync(args);
}

function approveDriveLocked() {
	if (!ensureDir()) return { error: 'write' };
	let lock = fs.open(dir + '/.lock', 'a', 0o600);
	if (!lock) return { error: 'lock' };
	let locked = false;
	try { locked = lock.lock('xn'); } catch (e) { locked = false; }
	if (!locked) { lock.close(); return { error: 'busy' }; }
	let result;
	try {
		let state = snapshot();
		if (!state.usb) { result = { error: 'usb' }; }
		else {
			let mod = optional('cortex.storage');
			if (!mod || type(mod.storage) != 'function') result = { error: 'unavailable' };
			else {
				try { result = mod.storage('approveMounted'); } catch (e) { result = { error: 'storage' }; }
				if (!result || result.ok !== true) result = result || { error: 'storage' };
				else if (active(state) || serviceRunning()) {
					// Recording must come back whatever happens after the stop.
					let sampler = system([service, 'stop']) == 0 ? acquireSamplerLock() : null;
					if (sampler) sampler.close();
					if (!runService(state) || !sampler) result = { error: 'service' };
					else result = status();
				} else result = status();
			}
		}
	} catch (e) { result = { error: 'storage' }; }
	lock.close();
	return result;
}

function clearLocked() {
	let state = snapshot();
	let mod = optional('cortex.analyticsstore');
	if (!mod || type(mod.clear) != 'function') return { error: 'unavailable' };
	let hstore = optional('cortex.historystore');
	if (hstore && type(hstore.clearEpoch) == 'function') {
		let bumped = false;
		try { bumped = hstore.clearEpoch() === true; } catch (e) { bumped = false; }
		if (!bumped) return { error: 'storage' };
	}
	let stop = active(state) || serviceRunning(), sampler = null, result = null;
	try {
		if (stop) {
			if (system([ service, 'stop' ]) != 0) {
				result = { error: 'service' };
			} else {
				sampler = acquireSamplerLock();
				if (!sampler) result = { error: 'service' };
			}
		}
		if (!result) {
			try { result = mod.clear(); }
			catch (e) { result = { error: 'storage' }; }
		}
	} catch (e) { result = { error: 'storage' }; }
	if (sampler) { sampler.close(); sampler = null; }
	let restartOk = !stop || runService(state);
	if (result && result.ok === true) {
		for (let path in [ '/tmp/easywrt-cloud-throughput.json', '/tmp/easywrt-cloud-throughput-cache.json' ]) {
			try { if (fs.lstat(path)) fs.unlink(path); } catch (e) {}
		}
		if (!restartOk) return { error: 'restart' };
		return status();
	}
	let code = result && type(result.error) == 'string' ? result.error : 'storage';
	let out = { error: code };
	if (result && result.untouched === true) out.untouched = true;
	return out;
}

function clearSync() {
	if (!ensureDir()) return { error: 'write' };
	let lock = fs.open(dir + '/.lock', 'a', 0o600);
	if (!lock) return { error: 'lock' };
	let locked = false;
	try { locked = lock.lock('xn'); } catch (e) { locked = false; }
	if (!locked) { lock.close(); return { error: 'busy' }; }
	let result;
	try { result = clearLocked(); } catch (e) { result = { error: 'storage' }; }
	lock.close();
	return result;
}

function clearHistory(req) {
	if (type(req?.reply) == 'function')
		return replyLater(req, 'clear', {}, clearSync);
	return clearSync();
}

function approveDrive(req) {
	if (!ensureDir()) return { error: 'write' };
	bus ??= require('ubus').connect(null, 130);
	const failure = { error: 'storage' };
	let result = bus?.defer('file', 'exec', {
		command: ucodeBin, params: [ analyticsScript, '__approve_drive' ]
	}, (rc, res) => {
		let out;
		if (!rc && res?.code === 0) {
			try { out = json(res.stdout); } catch (e) {}
		}
		req.reply(out && type(out) == 'object' ? out : failure);
	});
	if (!result) return failure;
	return result;
}
function summary(req) {
	let days = req?.args?.days;
	if (type(days) != 'int' || index(summaryDays, days) < 0) return { error: 'invalid' };
	try { return regional.summary(days); } catch (e) { return { error: 'unavailable' }; }
}

function lookup(req) {
	let ips = req?.args?.ips;
	if (type(ips) != 'array') return { error: 'invalid' };
	if (length(ips) > maxLookup) return { error: 'limit' };
	let countries = {}, providers = {}, seen = {};
	let names = providersAvailable();
	for (let ip in ips) {
		if (type(ip) != 'string' || length(ip) > 64 || !iptoarr(ip) || seen[ip]) continue;
		seen[ip] = true;
		if (names) {
			let name = geoip.provider(ip);
			if (name) providers[ip] = name;
		}
		let code = null;
		try { code = geoip.lookup(ip); } catch (e) { code = null; }
		if (type(code) == 'string' && match(code, /^[A-Za-z]{2}$/)) countries[ip] = uc(code);
	}
	return names ? { countries, providers } : { countries };
}

function flows(req) {
	let args = req?.args ?? {};
	let q = args.q ?? '';
	let geo = args.geoip ?? false;
	let prov = args.providers ?? false;
	let filters = type(args.filters) == 'object' && args.filters ? args.filters : {};
	if (type(q) != 'string' || length(q) > 256) return { error: 'invalid' };
	if (type(geo) != 'bool' || type(prov) != 'bool') return { error: 'invalid' };
	try {
		let call = {
			q: q,
			geoip: geo && geoipAvailable(),
			providers: prov && providersAvailable()
		};
		if (length(keys(filters))) call.filters = filters;
		return regional.flows(call);
	} catch (e) { return { error: 'unavailable' }; }
}

function geoipStatus() {
	let st = geoipAvailable() ? fs.lstat(dir + '/geoip.bin') : null;
	let job = null, size = null;
	try { job = geoip.job(); size = geoip.SIZE.download; } catch (e) { job = null; }
	return { present: !!st, size: st ? st.size : null, download: size, job };
}

function geoipDownload() {
	try { if (geoip.running()) return { error: 'running' }; geoip.queued(); }
	catch (e) { return { error: 'unavailable' }; }
	let code = 'import { download } from "cortex.geoip"; download();';
	system(`(/usr/bin/ucode -e '${code}' </dev/null >/dev/null 2>&1 &) >/dev/null 2>&1`);
	return { ok: true };
}

if (type(global.ARGV) == 'array' && length(global.ARGV) >= 3 && global.ARGV[0] == '__job') {
	let method = global.ARGV[1], args = {};
	try { args = json(global.ARGV[2]); } catch (e) {}
	let result;
	if (method == 'configure') result = configureSync(args);
	else if (method == 'clear') result = clearSync();
	else result = { error: 'invalid' };
	print(sprintf('%J', result));
	exit(0);
}

if (type(global.ARGV) == 'array' && length(global.ARGV) == 1 && global.ARGV[0] == '__approve_drive') {
	let result;
	try { result = approveDriveLocked(); } catch (e) { result = { error: 'storage' }; }
	print(sprintf('%J', result));
	exit(0);
}

return { 'easywrt.analytics': {
	status: { call: status },
	traffic_status: { call: trafficInfo },
	routes: { call: function() { return { routes: regional.liveRoutes() }; } },
	configure: { args: { events: false, regions: false, usb: false, days: 0 }, call: configure },
	clear: { call: clearHistory },
	approve_drive: { call: approveDrive },
	summary: { args: { days: 0 }, call: summary },
	lookup: { args: { ips: [] }, call: lookup },
	flows: { args: { q: '', geoip: false, providers: false, filters: {} }, call: flows },
	geoip_status: { call: geoipStatus },
	geoip_download: { call: geoipDownload },
	traffic_switch: { args: { on: false }, call: trafficSwitch }
} };
