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
function snapshot() {
	let source = fs.lstat(marker)?.type == 'file' ? trim(fs.readfile(marker, 32) || '') : '';
	if (source != 'adguard' && source != 'dnsmasq') source = '';
	let enabled = !!source;
	let out = { enabled, source, adguard: fs.lstat(agh)?.type == 'file', available: false, sites: [], domains: [], apps: [] };
	try {
		catalog();
		out.services = db.count;
		out.suffixes = length(db.services);
		if (!enabled || fs.lstat(path)?.type != 'file') return out;
		let state = json(fs.readfile(path, 600000));
		if (type(state?.domains) != 'object' || type(state.ts) != 'int') return out;
		out.stale = time() - state.ts > 90 || state.ts > time() + 10;
		if (out.stale) return out;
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
function configure(req) {
	const mode = req.args.source;
	if (mode != 'adguard' && mode != 'dnsmasq' && mode != 'off' && mode != 'clear') return { error: 'invalid' };
	if (mode == 'adguard' && fs.lstat(agh)?.type != 'file') return { error: 'missing' };
	ranked = null;
	return system(['/usr/libexec/easywrt-dns-control', mode]) == 0 ? { ok: true } : { error: 'configure' };
}
return { 'easywrt.activity': {
	snapshot: { call: snapshot }, configure: { args: { source: '' }, call: configure }
} };
