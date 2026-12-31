'use strict';
import * as fs from 'fs';

const marker = '/etc/easywrt-activity/enabled';
const path = '/tmp/easywrt-activity/state.json';
const database = '/usr/share/easywrt/activity.json';
const agh = '/tmp/lib/adguardhome/data/querylog.json';
let db, rules, ranked;

function catalog() {
	if (db) return;
	let data = json(fs.readfile(database));
	rules = {};
	for (let rule in data.suffixes) rules[rule] = true;
	delete data.suffixes;
	db = data;
}

// Apply the longest matching PSL rule, including wildcards and exceptions.
// Service matching independently uses the most specific label-bounded suffix.
function identify(host) {
	let labels = split(host, '.'), end = length(labels) - 1, boundary = end, app = null;
	let suffix = labels[end];
	for (let i = end - 1; i >= 0; i--) {
		let wildcard = rules['*.' + suffix];
		suffix = labels[i] + '.' + suffix;
		if (wildcard || rules[suffix]) boundary = i;
		if (rules['!' + suffix]) boundary = i + 1;
		if (db.services[suffix]) app = db.services[suffix];
	}
	return { site: join('.', slice(labels, boundary > 0 ? boundary - 1 : 0)), app };
}

function add(bucket, name, n, app) {
	let row = bucket[name];
	if (!row) row = bucket[name] = { name, queries: 0, app: app?.[0], category: app?.[1] };
	row.queries += n;
}
function top(bucket) {
	let rows = values(bucket);
	sort(rows, (a, b) => b.queries - a.queries || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return slice(rows, 0, 50);
}
function rank(state) {
	let apps = {}, sites = {}, domains = {}, matched = 0, total = 0;
	for (let host, n in state.domains) {
		if (type(n) != 'int' || n <= 0 || length(host) > 253 || !match(host, /^([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/)) continue;
		let d = identify(host);
		total += n;
		add(domains, host, n, d.app);
		if (d.app && (d.app[1] == 'infrastructure' || d.app[1] == 'advertising')) continue;
		add(sites, d.site, n, db.services[d.site]);
		if (d.app && d.app[1] != 'hosting') {
			add(apps, d.app[0], n, d.app);
			matched += n;
		}
	}
	return { apps: top(apps), sites: top(sites), domains: top(domains), total, matched,
		unique: length(domains), since: state.since, ts: state.ts, dropped: state.dropped || 0 };
}
function dnsmasq_logging() {
	try {
		let on = false;
		require('uci').cursor().foreach('dhcp', 'dnsmasq', (s) => {
			if (s.logqueries == '1' || s.logqueries === true) on = true;
		});
		return on;
	} catch (e) { return null; }
}
function snapshot() {
	let source = fs.lstat(marker)?.type == 'file' ? trim(fs.readfile(marker, 32) || '') : '';
	if (source != 'adguard' && source != 'dnsmasq') source = '';
	let enabled = !!source;
	let out = { enabled, source, adguard: fs.lstat(agh)?.type == 'file', available: false, sites: [], domains: [], apps: [] };
	if (source == 'dnsmasq') out.queryLogging = dnsmasq_logging();
	try {
		catalog();
		out.services = db.count;
		out.suffixes = length(db.services);
		if (!enabled) return out;
		if (fs.lstat(path)?.type != 'file') {
			out.starting = time() - fs.stat(marker).mtime < 60;
			return out;
		}
		let state = json(fs.readfile(path, 600000));
		if (type(state?.domains) != 'object' || type(state.ts) != 'int') return out;
		out.stale = time() - state.ts > 90 || state.ts > time() + 10;
		if (out.stale) return out;
		if (source == 'adguard') {
			try { out.deviceApps = loadfile('/usr/share/easywrt/device-apps.uc')().rank(); } catch (e) {}
		}
		let g = state.guard;
		if (source == 'adguard' && type(g?.queries) == 'int' && type(g.blocked) == 'int' && type(g.since) == 'int' &&
		    g.queries >= g.blocked && g.blocked >= 0)
			out.guard = { queries: g.queries, blocked: g.blocked, since: g.since };
		/* ranking takes about 0.4 s on a router and the counts move
		   slowly: reuse it for 30 s unless the counters were reset */
		if (ranked?.since !== state.since || !(time() - ranked.at < 30 && time() >= ranked.at))
			ranked = { at: time(), since: state.since, value: rank(state) };
		return { ...out, ...ranked.value, available: true, updated: state.updated, partial: state.partial || false, unavailable: state.unavailable || false };
	} catch (e) { out.error = 'database'; return out; }
}
/* the last day of uploaded Cloudflare history, ranked like the local log;
   kept for five minutes because each read is a request to the Worker.
   easywrt.cloud runs in this rpcd, so it is called deferred. */
let uploaded_cache, bus;
function uploaded(req) {
	let source = fs.lstat(marker)?.type == 'file' ? trim(fs.readfile(marker, 32) || '') : '';
	if (source != 'adguard' && source != 'dnsmasq') return { available: false };
	if (uploaded_cache && time() - uploaded_cache.at < 300 && time() >= uploaded_cache.at) return uploaded_cache.value;
	const done = (h) => {
		let out = { available: false };
		try {
			if (type(h?.domains) == 'array' && type(h.total) == 'int' && h.windows > 0) {
				let domains = {};
				for (let r in h.domains) if (type(r?.name) == 'string' && type(r.queries) == 'int') domains[r.name] = r.queries;
				catalog();
				out = { ...rank({ domains }), total: h.total, available: true, uploaded: true };
			}
		} catch (e) {}
		uploaded_cache = { at: time(), value: out };
		return out;
	};
	bus ??= require('ubus').connect();
	let call = bus?.defer('easywrt.cloud', 'history', { days: 1 }, (rc, h) => req.reply(done(rc == 0 ? h : null)));
	return call ?? done(null);
}
function configure(req) {
	const mode = req.args.source;
	if (mode != 'adguard' && mode != 'dnsmasq' && mode != 'off' && mode != 'clear') return { error: 'invalid' };
	if (mode == 'adguard' && fs.lstat(agh)?.type != 'file') return { error: 'missing' };
	ranked = null;
	return system(['/usr/libexec/easywrt-dns-control', mode]) == 0 ? { ok: true } : { error: 'configure' };
}
return { 'easywrt.activity': {
	snapshot: { call: snapshot }, uploaded: { call: uploaded }, configure: { args: { source: '' }, call: configure }
} };
