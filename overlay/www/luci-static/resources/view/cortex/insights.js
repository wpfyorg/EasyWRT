'use strict';
'require view';
'require rpc';
'require dom';
'require ui';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.connections as liveView';
'require cortex.insightstats as stats';
// Modified by EasyWRT on 2026-12-25; based on luci-cortex by dtechterminal.

/*
 * Cortex insights: traffic activity from the bandwidth monitor (nlbwmon),
 * per client and per application (protocol/port), for the current or a
 * stored accounting period. Licensed to the public under the Apache
 * License 2.0.
 */


function getLoader() {
	if (typeof L != 'undefined' && L && typeof L.require == 'function') return L;
	if (typeof window != 'undefined' && window.L && typeof window.L.require == 'function') return window.L;
	return null;
}

function optionalModule(name, has, injected) {
	const L = getLoader();
	if (!L) return Promise.resolve(injected && has(injected) ? injected : null);
	let pending;
	try { pending = L.require(name); } catch (e) { return Promise.resolve(null); }
	return Promise.resolve(pending).catch(() => null).then((mod) => mod && has(mod) ? mod : null);
}

function hasNlbw(mod) {
	return !!mod && typeof mod.periods == 'function' && typeof mod.names == 'function' &&
		(typeof mod.run == 'function' || typeof mod.runState == 'function') && typeof mod.key == 'function';
}

async function routeWritable(path) {
	if (typeof ui == 'undefined' || !ui.menu?.load) return true;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false && node.readonly !== true;
	} catch (e) { return false; }
}

/* Same read-only conntrack snapshot as LuCI Status > Connections.
 * This is neither a firewall log nor historical accounting. */
const analyticsStatus = rpc.declare({ object: 'easywrt.analytics', method: 'status', reject: true });
const liveRoutes = rpc.declare({ object: 'easywrt.analytics', method: 'routes', reject: true });
function ipKey(ip) {
	const s = String(ip || '').toLowerCase();
	const full = typeof data.isIp6 == 'function' && typeof data.v6expand == 'function' && data.isIp6(s) ? data.v6expand(s) : '';
	return full ? full.split(':').map((g) => /^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16).toString(16) : g).join(':') : s;
}
function flowKey(c) {
	return [ ipKey(c.src), c.sport, ipKey(c.dst), c.dport, String(c.layer4 || c.protocol || '').toLowerCase() ].join('|');
}
const lookup = rpc.declare({ object: 'easywrt.analytics', method: 'lookup', params: [ 'ips' ], reject: true });
const flows = rpc.declare({ object: 'easywrt.analytics', method: 'flows', params: [ 'q', 'geoip', 'providers', 'filters' ], reject: true });
const connections = rpc.declare({ object: 'luci', method: 'getConntrackList', reject: true });

function destinationScope(ip) {
	if (/^(ff[0-9a-f]{2}:|2(?:2[4-9]|3[0-9])\.)/i.test(ip)) return _('Multicast');
	if (ip === '::1' || data.isLinkLocal(ip) || data.isULA(ip) || data.isPrivate4(ip)) return _('Private network');
	return null;
}

function endpoint(ip, port) {
	return port == null ? ip : (ip.includes(':') ? '[' + ip + ']' : ip) + ':' + port;
}

function share(n, total) {
	const pct = total ? n / total * 100 : 0;

	return E('span', { 'class': 'u-share' }, [ E('span', { 'class': 'u-bar' }, [ E('i', { 'style': `width:${pct.toFixed(1)}%` }) ]), `${pct.toFixed(pct < 10 ? 1 : 0)} %` ]);
}

function missingActivity(deps) {
	if (!deps || deps.ok === false || !deps.missing || !Array.isArray(deps.missing.activity))
		return [];
	return deps.missing.activity.filter((p) => p === 'nlbwmon' || p === 'luci-app-nlbwmon');
}

/* Bound read-only RPC waits so the Connections view can show a retryable
   state instead of loading forever. No write RPC is retried here. */
function withTimeout(promise, ms) {
	return new Promise((resolve) => {
		let done = false;
		const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
		const t = setTimeout(() => finish(null), ms);
		Promise.resolve(promise).then(finish, () => finish(null));
	});
}

return view.extend({
	async load() {
		const [ nlbwMod, regions, , apMod ] = await Promise.all([
			optionalModule('cortex.nlbw', hasNlbw, typeof nlbw != 'undefined' ? nlbw : null),
			optionalModule('cortex.regions', m => typeof m.create == 'function'),
			data.useStyles(),
			optionalModule('cortex.accesspoints', m => typeof m.snapshot == 'function')
		]);
		const L = getLoader();
		this.nlbw = nlbwMod;
		this.traffic = !!nlbwMod;
		this.regionModule = regions;
		this.apMod = apMod;

		const jobs = [
			regions ? L.resolveDefault(analyticsStatus(), null) : null,
			data.load(false, { bandwidth: this.traffic && !!regions }),
			Promise.resolve(null),
			Promise.resolve({}),
			Promise.resolve({ ok: true, missing: {} }),
			Promise.resolve(false),
			apMod ? Promise.resolve().then(() => apMod.snapshot()).catch(() => null) : null
		];
		if (nlbwMod) {
			jobs[3] = nlbwMod.names();
			jobs[4] = typeof nlbwMod.dependencies == 'function' ? nlbwMod.dependencies() : Promise.resolve({ ok: true, missing: {} });
			jobs[5] = routeWritable([ 'admin', 'settings', 'management' ]);
		}
		const ready = Promise.all(jobs);
		return regions ? { ready } : { values: await ready };
	},

	render({ ready, values }) {
		const page = E('div', { class: 'u-list u-ins-page' });
		if (!ready) return this.renderTables(page, values);

		// Show the map without waiting for device discovery and accounting.
		this.regional = this.regionModule.create();
		this.regionBox = E('div', { class: 'u-ins-reg' }, [ this.regional.node ]);
		const status = E('p', { class: 'u-note', role: 'status' }, [ _('Loading clients…') ]);
		page.append(this.regionBox, status);
		ready.then(result => this.renderTables(page, result)).catch(err => {
			status.textContent = _('Could not load clients. Refresh the page to try again.');
			console.error(err);
		});
		return page;
	},

	renderTables(page, [ analytics, snap, periods, protos, deps, writable, apSnap ]) {
		this.analytics = analytics;
		const nlbwMod = this.nlbw;
		this.snap = snap;
		this.aps = apSnap?.aps || [];
		this.snapAt = Date.now();
		this.nlbw = nlbwMod || (typeof nlbw != 'undefined' ? nlbw : null);
		this.traffic = !!this.nlbw;
		this.deps = deps || { ok: true, missing: {} };
		this.nlbwMissing = missingActivity(this.deps);
		this.featureWritable = writable !== false;
		this.install = null;
		this.nlbwRun = null;
		this.activityLoaded = false;
		this.raw = null;
		this.period = '';
		this.mode = cui.store('cortex.ins.mode') == 'clients' ? 'clients' : 'apps';
		this.query = '';
		this.filters = {};
		this.names = protos;
		this.protocolNamesState = protos?.state || 'ok';

		this.periods = (periods && Array.isArray(periods.periods)) ? periods.periods.slice().sort().reverse() : [];
		if (this.traffic && this.nlbw?.periods && this.snap?.nlbwState?.state !== 'unavailable') {
			Promise.resolve().then(() => this.nlbw.periods()).then((p) => {
				const list = (p && Array.isArray(p.periods)) ? p.periods.slice().sort().reverse() : [];
				if (list.join('\0') === this.periods.join('\0')) return;
				this.periods = list;
				this.drawSide();
			}).catch(() => {});
		}
		this.groupsBox = E('div');
		this.sideBox = E('div', { 'class': 'u-ins-side' });
		this.search = cui.search(_('Search'), (q) => { this.query = q; this.draw(); });

		const phonebar = cui.side([ this.sideBox ]);

		this.table = new cui.Table([], { id: 'ins' });
		this.flowsCapped = false;
		this.flowsAvailable = true;
		this.flowTimer = null;
		this.flowTable = liveView.create(client => cui.client(client || { kind: 'generic' }, 24, 'cx-icon u-glyph'), () => {
			if (!this.flowsCapped) return;
			clearTimeout(this.flowTimer);
			this.flowTimer = setTimeout(() => {
				this.flowTimer = null;
				if (this.flowsCapped) this.fetchFlows();
			}, 300);
		}, this.regionModule ? _('Countries are looked up on this router, using data you download in Collection settings.') : '');
		this.flows = this.flowTable.node;
		this.headBox = E('div', { 'class': 'u-ins-head' });
		const combined = this.traffic && this.regionModule;
		this.body = E('section', { 'class': combined ? 'u-ins-act' : 'u-ins u-card u-ins-act' }, [ combined ? '' : E('h3', { 'class': 'u-card-t' }, [ _('Activity') ]),
			this.table.node, E('div', { 'class': 'u-tbl-bar' }, [ this.table.foot ]) ]);
		this.body.hidden = !this.traffic;
		let lists = '';
		if (this.regionModule) {
			this.rankings = stats.create(this.snap, false, combined ? this.body : null, this.aps);
			if (combined) {
				const showActivity = () => this.rankings.showActivity();
				this.sideBox.addEventListener('input', showActivity);
				this.sideBox.addEventListener('change', showActivity);
			}
			lists = this.rankings.lists;
		}

		this.drawHead();
		this.drawSide();
		this.fetchActivity();

		/* Keep the two conntrack scans out of startup until Connections is visible. */
		const seen = (el, first) => {
			if (!el || typeof IntersectionObserver != 'function') {
				first?.();
				return () => true;
			}
			let on = false;
			new IntersectionObserver((es) => {
				on = es[es.length - 1].isIntersecting;
				if (on && first) {
					first();
					first = null;
				}
			}).observe(el);
			return () => on;
		};
		const actSeen = seen(this.body), flowSeen = seen(this.flows, () => this.fetchFlows());
		if (this.traffic)
			data.poll(() => actSeen() && !this.period ? this.fetchActivity() : Promise.resolve(), 30);
		data.poll(() => flowSeen() ? this.fetchFlows() : Promise.resolve(), 10);
		if (this.regionModule) {
			const regSeen = seen(this.regionBox), listSeen = seen(lists);
			data.poll(() => regSeen() ? this.regional.refresh() : Promise.resolve(), 30);
			data.poll(() => listSeen() ? this.fetchRankings() : Promise.resolve(), 30);
		}

		dom.content(page, [ phonebar, this.headBox, this.regionBox || '', lists, combined ? '' : this.body, this.flows ]);
		return page;
	},

	/* Collection settings live behind one button; the page only says when
	   storage is chosen but nothing is being recorded. */
	drawHead() {
		const a = this.analytics;
		if (!this.regionModule) return dom.content(this.headBox, []);
		dom.content(this.headBox, [
			a?.usb === true && !a.events && !a.regions ? E('p', { 'class': 'u-ins-off', 'role': 'status' },
				[ _('Nothing is being recorded. Turn on Keep timeline events to keep device history.') ]) : '',
			E('button', { 'type': 'button', 'class': 'btn', 'click': () => this.openCollection() }, [ _('Collection settings') ])
		]);
	},

	async openCollection() {
		const current = await L.resolveDefault(analyticsStatus(), null);
		if (current) this.analytics = current;
		this.drawHead();
		const form = this.regionModule.collectionSettings(this.analytics, (status) => {
			this.analytics = status;
			this.drawHead();
			return this.regional?.refresh();
		});
		ui.showModal(_('Collection settings'), [ form,
			E('div', { 'class': 'button-row' }, [ E('button', { 'type': 'button', 'class': 'btn', 'click': () => { if (form.dataset.busy !== '1') ui.hideModal(); } }, [ _('Close') ]) ]) ]);
	},

	drawSide() {
		if (!this.traffic) {
			dom.content(this.sideBox, []);
			return;
		}
		const sel = E('select', { 'aria-label': _('Accounting period'), 'change': (ev) => { this.period = ev.target.value; this.fetchActivity(); } },
			[ E('option', { 'value': '' }, [ _('Current period') ]) ].concat(this.periods.map((p) => E('option', { 'value': p, 'selected': p == this.period ? '' : null }, [ `${_('Period from')} ${p}` ]))));
		dom.content(this.sideBox, [
			E('h3', { 'class': 'u-card-t' }, [ _('Activity') ]),
			cui.group('ins.anchor', _('Anchor by'), [ E('div', { 'class': 'u-fradios' }, [ [ 'apps', _('Applications') ], [ 'clients', _('Clients') ] ].map(([ id, label ]) =>
				E('label', { 'class': 'u-fcheck' }, [ E('input', { 'type': 'radio', 'name': 'ins-anchor', 'checked': this.mode == id ? '' : null, 'change': () => {
					this.mode = id;
					this.filters = {};
					cui.store('cortex.ins.mode', id);
					this.draw();
				} }), E('span', {}, [ label ]) ]))) ]),
			this.groupsBox,
			cui.group('ins.period', _('Accounting Period'), [ E('div', { 'class': 'u-fgrp-sel' }, [ sel ]) ]),
			this.search,
			cui.links([
				[ _('Clear Filters'), () => { this.filters = {}; this.search.querySelector('input').value = ''; this.query = ''; this.draw(); } ],
				[ _('Customize Columns'), () => { this.rankings?.showActivity(); this.table.customize(); } ],
				[ _('Download activity CSV'), () => this.download() ],
				[ _('Feature dependencies'), () => location.href = L.url('admin/settings/management') ]
			])
		]);
	},

	fetch() {
		return Promise.all([ this.fetchActivity(), this.fetchFlows() ]);
	},

	async fetchRankings() {
		const [ fresh, apSnap ] = await Promise.all([
			L.resolveDefault(data.load(true, { bandwidth: this.traffic }), null),
			this.apMod ? L.resolveDefault(this.apMod.snapshot(true), null) : null
		]);
		if (fresh) { this.snap = fresh; this.snapAt = Date.now(); }
		if (apSnap) this.aps = apSnap.aps || [];
		return this.rankings.refresh(this.snap, this.aps);
	},

	async fetchFlows() {
		const request = this.flowReq = {};
		const stale = Date.now() - this.snapAt > 60000;
		const freshP = stale ? L.resolveDefault(data.load(true, { bandwidth: false }), null) : null;
		let fresh = null, snap = this.snap;
		const takeSnap = () => {
			if (!stale) return;
			if (fresh) { this.snap = snap = fresh; this.snapAt = Date.now(); }
			else snap = { ...snap, clients: [] };
		};
		const makeClients = () => {
			const clients = new Map();
			for (const c of snap?.clients || []) {
				const offline = c.online === false || c.stale;
				for (const ip of [ c.ip, ...(c.ipaddrs || []), ...(c.ip6addrs || []) ]) {
					if (!ip) continue;
					const key = ipKey(ip);
					if (!offline || !clients.has(key)) clients.set(key, c);
				}
			}
			return clients;
		};

		if (this.analytics && this.flowsAvailable !== false) {
			const q = this.flowsCapped ? (this.flowTable.getSearch?.() || '') : '';
			let filters = null;
			if (q) {
				const terms = String(q).toLowerCase().split(/\s+/).filter(Boolean);
				if (terms.length) {
					const clientMap = {};
					for (const [ip, c] of makeClients())
						if (c?.display) clientMap[ip] = String(c.display).toLowerCase();
					const countries = {};
					const regionName = (code) => this.regionModule?.regionName?.(code) || code;
					for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
						const code = String.fromCharCode(a, b);
						const name = String(regionName(code) || code).toLowerCase();
						if (terms.some((t) => name.indexOf(t) >= 0)) countries[code] = name;
					}
					filters = {
						clients: clientMap, countries,
						scopes: { private: _('Private network').toLowerCase(), multicast: _('Multicast').toLowerCase() }
					};
				}
			}
			let reply;
			try {
				reply = filters
					? await flows(q, !!this.analytics.geoip, !!this.analytics.providers, filters)
					: await flows(q, !!this.analytics.geoip, !!this.analytics.providers);
			} catch (e) {
				if (request !== this.flowReq) return;
				if (/-32601|method not found|object not found/i.test(String(e?.message || e)))
					this.flowsAvailable = false;
			}
			if (request !== this.flowReq) return;
			if (reply && reply.error) reply = null;
			if (reply !== undefined && reply !== null) {
				if (!Array.isArray(reply?.rows)) {
					this.flowsCapped = false;
					this.live = null;
					this.flowTable.update(null);
					return;
				}
				if (stale) {
					fresh = await freshP;
					if (request !== this.flowReq) return;
					takeSnap();
				}
				const rows = reply.rows;
				const clients = makeClients();
				const scopes = new Map();
				for (const c of rows)
					if (c.dst && !scopes.has(c.dst)) scopes.set(c.dst, destinationScope(c.dst));
				this.live = rows.map(c => {
					const client = clients.get(ipKey(c.src));
					const code = c.countryCode;
					const joined = c.route !== undefined || c.exit !== undefined || c.app !== undefined
						? { route: c.route, exit: c.exit, app: c.app } : {};
					return {
						...joined, src: c.src, dst: c.dst, sport: c.sport, dport: c.dport,
						source: client?.display || endpoint(c.src || '', c.sport),
						client, mac: client?.mac, destination: endpoint(c.dst || '', c.dport),
						provider: c.provider, countryCode: code, country: scopes.get(c.dst) || (code && (this.regionModule?.regionName?.(code) || code)),
						protocol: String(c.protocol || '').toUpperCase(),
						bytes: c.bytes ?? null, packets: c.packets ?? null
					};
				});
				this.flowsCapped = !!reply.capped || (!!q && reply.total > rows.length);
				const meta = reply.capped
					? { capped: true, total: reply.total, matched: reply.matched, routeCounts: reply.routeCounts, protocolsByRoute: reply.protocolsByRoute }
					: null;
				/* Plain country text only: drop the flag code from the rendered rows. */
				this.flowTable.update(this.live && this.live.map(({ countryCode, ...row }) => row), undefined, meta);
				return;
			}
		}

		const [ reply, freshOld ] = await Promise.all([
			L.resolveDefault(connections(), null),
			freshP
		]);
		if (request !== this.flowReq) return;
		if (stale) { fresh = freshOld; takeSnap(); }
		const list = Array.isArray(reply?.result) ? reply.result : null;
		const clients = makeClients();
		const scopes = new Map();
		for (const c of list || []) {
			if (c.dst && !scopes.has(c.dst)) scopes.set(c.dst, destinationScope(c.dst));
		}
		const routes = new Map();
		let countries = {}, providers = {};
		if (list?.length && this.analytics) {
			const ips = Array.from(scopes.keys()).filter(ip => !scopes.get(ip)).slice(0, 256);
			const [ geo, exits ] = await Promise.all([
				(this.analytics.geoip || this.analytics.providers) && ips.length ? L.resolveDefault(lookup(ips), null) : null,
				L.resolveDefault(liveRoutes(), null)
			]);
			if (request !== this.flowReq) return;
			countries = geo?.countries || {};
			providers = geo?.providers || {};
			for (const r of exits?.routes || []) {
				const key = flowKey(r);
				routes.set(key, routes.has(key) ? null : { route: r.route, exit: r.exit, app: r.app });
			}
		}
		this.flowsCapped = false;
		this.live = list && list.map(c => {
			const client = clients.get(ipKey(c.src));
			const code = countries[c.dst];
			return {
				...routes.get(flowKey(c)), src: c.src, dst: c.dst, sport: c.sport, dport: c.dport,
				source: client?.display || endpoint(c.src || '', c.sport),
				client, mac: client?.mac, destination: endpoint(c.dst || '', c.dport),
				provider: providers[c.dst], countryCode: code, country: scopes.get(c.dst) || (code && (this.regionModule?.regionName?.(code) || code)),
				protocol: String(c.layer4 || '').toUpperCase(),
				bytes: c.bytes ?? null, packets: c.packets ?? null
			};
		});
		/* Plain country text only: drop the flag code from the rendered rows. */
		this.flowTable.update(this.live && this.live.map(({ countryCode, ...row }) => row));
	},

	fetchActivity() {
		if (!this.nlbw)
			return Promise.resolve();
		const request = this.actReq = {};
		const args = [ 'download', '-g', 'mac,proto,port', '-o', '-rx_bytes' ];

		if (this.period)
			args.push('-t', this.period);

		const state = typeof this.nlbw.runState == 'function' ? this.nlbw.runState(args) :
			this.nlbw.run(args).then((j) => ({ ok: j != null, data: j }));

		return state.then((res) => {
			if (request !== this.actReq) return;
			this.nlbwRun = res || { ok: false, denied: false };
			const j = res && res.ok ? res.data : null;
			const rows = [];

			if (j && Array.isArray(j.columns)) {
				const col = {};

				j.columns.forEach((c, i) => col[c] = i);
				(j.data || []).forEach((r) => rows.push({
					mac: String(r[col.mac] || '').toUpperCase(), proto: r[col.proto], port: r[col.port],
					conns: r[col.conns] || 0, rx: r[col.rx_bytes] || 0, tx: r[col.tx_bytes] || 0
				}));
			}

			this.raw = j && Array.isArray(j.columns) ? rows : null;
			this.activityLoaded = true;
			this.draw();
		});
	},

	activityState() {
		if (this.raw != null) return 'ok';
		if (this.nlbwMissing.length) return 'missing';
		if (!this.activityLoaded) return 'loading';
		if (this.nlbwRun?.denied) return 'denied';
		if (this.nlbwRun?.absent) return 'absent';
		if (this.nlbwRun && this.nlbwRun.ok === false && this.nlbwRun.error && this.nlbwRun.error !== 'empty') return 'unavailable';
		if (this.deps?.ok === false) return 'unknown';
		return 'stopped';
	},

	activityEmpty(state) {
		const mgmt = () => E('a', { 'class': 'u-link', 'href': L.url('admin/settings/addons') }, [ _('Open Add-ons') ]);
		const wrap = (icon, title, text, extra = []) => E('div', { 'class': 'u-ins-state' }, [
			E('p', {}, [ E('strong', {}, [ title ]), text ? ' ' + text : '' ]), ...extra
		]);
		const inst = this.install;

		if (state === 'loading')
			return wrap('refresh-cw', _('Loading traffic data…'), '');

		if (state === 'missing') {
			const extra = [];
			const blockers = Array.isArray(inst?.blockers) ? inst.blockers.filter(Boolean) : [];

			if (inst?.busy)
				extra.push(E('p', { 'class': 'u-muted', 'role': 'status' }, [ inst.status || _('Installing packages…') ]));
			else if (inst?.reason || blockers.length) {
				const lines = [ inst.reason, ...blockers ].filter(Boolean);
				extra.push(E('div', { 'class': 'u-sinfo warn', 'role': 'alert' }, [
					data.icon('triangle-alert'),
					E('div', {}, [ E('strong', {}, [ _('Install is not available') ]),
						E('ul', {}, lines.map((line) => E('li', {}, [ line ]))) ])
				]));
			}

			if (!inst?.busy && !inst?.blocked) {
				if (this.featureWritable)
					extra.push(E('div', { 'class': 'u-mgmt-actions' }, [
						E('button', { 'type': 'button', 'class': 'btn cbi-button-positive', 'click': () => this.reviewInstall() }, [ _('Install bandwidth monitor') ])
					]));
				else
					extra.push(E('p', { 'class': 'u-muted' }, [ _('Installing packages requires administrator write access.') ]));
			}

			if (!this.featureWritable || inst?.blocked || inst?.reason)
				extra.push(E('p', { 'class': 'u-muted' }, [
					_('Install the bandwidth monitor from Add-ons, or open Settings > Management > Feature dependencies.')
				]));

			extra.push(E('div', { 'class': 'u-mgmt-actions' }, [ mgmt() ]));

			return wrap('triangle-alert', _('Traffic usage reporting is not installed'),
				_('Traffic activity needs the bandwidth monitor, which is not installed.'), extra);
		}

		if (state === 'denied') {
			return wrap('lock', _('Traffic accounting is not available for this account'),
				_('Reading the bandwidth monitor requires permission for traffic accounting. Ask an administrator to grant access.'),
				[ E('div', { 'class': 'u-mgmt-actions' }, [
					E('button', { 'type': 'button', 'class': 'btn', 'click': () => this.refreshActivity() }, [ _('Refresh') ]),
					mgmt()
				]) ]);
		}

		if (state === 'unknown') {
			return wrap('triangle-alert', _('Traffic activity unavailable'),
				_('Could not check whether the bandwidth monitor is installed or read its data. Check the router connection and try again.'),
				[ E('div', { 'class': 'u-mgmt-actions' }, [
					E('button', { 'type': 'button', 'class': 'btn', 'click': () => this.refreshActivity() }, [ _('Refresh') ]),
					mgmt()
				]) ]);
		}

		if (state === 'absent') {
			return wrap('triangle-alert', _('Traffic accounting is not installed'),
				_('The bandwidth monitor service is not installed on this router. Open Add-ons to install it.'),
				[ E('div', { 'class': 'u-mgmt-actions' }, [
					E('button', { 'type': 'button', 'class': 'btn', 'click': () => this.refreshActivity() }, [ _('Refresh') ]),
					mgmt()
				]) ]);
		}

		if (state === 'unavailable') {
			return wrap('triangle-alert', _('Traffic accounting is unavailable'),
				_('Could not read traffic accounting data. Check that the bandwidth monitor is running and the router connection is working.'),
				[ E('div', { 'class': 'u-mgmt-actions' }, [
					E('button', { 'type': 'button', 'class': 'btn', 'click': () => this.refreshActivity() }, [ _('Refresh') ]),
					mgmt()
				]) ]);
		}

		return wrap('chart-no-axes-column', _('No traffic accounting data yet'),
			_('The bandwidth monitor is installed but is not collecting data or has not recorded any traffic yet. Check that the service is running under System > Startup, then refresh.'),
			[ E('div', { 'class': 'u-mgmt-actions' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': () => this.refreshActivity() }, [ _('Refresh') ]),
				mgmt()
			]) ]);
	},

	async refreshActivityData() {
		if (!this.nlbw) return;
		const [ deps, periods ] = await Promise.all([
			typeof this.nlbw.dependencies == 'function' ? this.nlbw.dependencies() : Promise.resolve(this.deps),
			this.nlbw.periods()
		]);

		if (deps) this.deps = deps;
		this.nlbwMissing = missingActivity(this.deps);
		if (periods && Array.isArray(periods.periods))
			this.periods = periods.periods.slice().sort().reverse();
		this.drawSide();
		await this.fetchActivity();
	},

	refreshActivity() {
		if (this.install?.busy) return Promise.resolve();
		this.activityLoaded = false;
		this.raw = null;
		this.draw();
		return this.refreshActivityData();
	},

	async reviewInstall() {
		if (!this.featureWritable || this.install?.busy || this.install?.blocked) return;
		this.install = { busy: true, status: _('Checking what will be installed…') };
		this.draw();
		const res = this.nlbw && typeof this.nlbw.reviewFeature == 'function' ? await this.nlbw.reviewFeature('activity') :
			{ ok: false, denied: false, review: null, reason: _('Installing packages is not available on this router.') };
		const r = res.review;
		const blockers = Array.isArray(r?.blockers) ? r.blockers.filter(Boolean) : [];

		if (res.denied || !res.ok || !r || r.can_apply !== true) {
			this.install = { blocked: true, denied: !!res.denied,
				reason: res.reason || r?.reason || blockers[0] || _('This install is not available on this router right now.'),
				blockers };
			this.draw();
			return;
		}

		this.install = { review: r };
		this.draw();
		this.confirmInstall(r);
	},

	confirmInstall(review) {
		const warnings = Array.isArray(review.warnings) ? review.warnings.filter(Boolean) : [];
		const status = E('p', { 'class': 'u-muted', 'role': 'status' }, [ _('Ready to install.') ]);
		const note = E('p', { 'class': 'u-muted' }, [
			E('a', { 'class': 'u-link', 'href': L.url('admin/settings/addons') }, [ _('Open Add-ons') ])
		]);
		const cancel = E('button', { 'type': 'button', 'class': 'btn', 'click': () => {
			ui.hideModal();
			if (!this.install?.busy) {
				if (!this.install?.blocked) this.install = null;
				this.draw();
			}
		} }, [ _('Cancel') ]);
		const confirm = E('button', { 'type': 'button', 'class': 'btn cbi-button-positive', 'click': async () => {
			if (confirm.disabled) return;
			confirm.disabled = cancel.disabled = true;
			confirm.textContent = _('Installing…');
			status.textContent = _('Installing packages…');
			status.className = 'u-muted';
			this.install = { busy: true, status: status.textContent };
			this.draw();
			const res = this.nlbw && typeof this.nlbw.applyFeature == 'function' ? await this.nlbw.applyFeature('activity', {
				pollMs: this.jobPollMs, timeout: this.jobTimeoutMs,
				onProgress: (job) => {
					const text = this.nlbw.jobProgress(job);
					status.textContent = text;
					this.install = { busy: true, status: text };
				}
			}) : { ok: false, reason: _('Installing packages is not available on this router.') };

			if (res.ok) {
				status.textContent = _('Packages installed. Refreshing traffic data…');
				this.install = { busy: true, status: status.textContent };
				ui.hideModal();
				await this.refreshActivityData();
				this.install = null;
				this.draw();
				return;
			}

			const blockers = Array.isArray(res.blockers) ? res.blockers.filter(Boolean) : [];
			const reason = res.reason || blockers[0] || _('The install did not finish.');
			this.install = { blocked: !!res.denied, denied: !!res.denied, reason, blockers };
			status.className = 'u-bad';
			status.setAttribute('role', 'alert');
			status.textContent = [ reason, ...blockers ].filter((x, i, a) => x && a.indexOf(x) === i).join(' ');
			confirm.hidden = true;
			cancel.disabled = false;
			cancel.textContent = _('Close');
			this.draw();
		} }, [ _('Install') ]);

		ui.showModal(_('Install bandwidth monitor?'), [
			E('p', {}, [ _('Install the bandwidth monitor to collect traffic activity?') ]),
			...warnings.map((w) => E('p', { 'class': 'u-warn' }, [ w ])),
			status, note,
			E('div', { 'class': 'button-row' }, [ cancel, confirm ])
		]);
	},

	appName(proto, port) {
		const service = [ proto || _('Protocol'), port || null ].filter(Boolean).join('/');

		return this.names[this.nlbw ? this.nlbw.key(proto, port) : `${proto} ${port}`] || _('Unknown (%s)').format(service);
	},

	download() {
		const period = this.period || _('Current period');
		const subject = this.mode == 'clients' ? _('Client') : _('Application');
		const columns = [ subject, _('Period'), _('Download bytes'), _('Upload bytes'), _('Tracked connection entries') ];
		const rows = (this.table.rows || []).map((row) => [ row.name, period, row.rx, row.tx, row.conns ]);
		cui.downloadCSV('cortex-activity.csv', [ columns, ...rows ]);
	},

	/* Raw (mac, proto, port) rows -> client or application rows. */
	rows() {
		const by = Object.create(null);
		const clients = {};

		this.snap.clients.forEach((c) => clients[c.mac] = c);

		/* The router's own addresses: shown as the router, not as a MAC. */
		Object.values(this.snap.devices || {}).forEach((d) => {
			if (d.mac) clients[String(d.mac).toUpperCase()] ??= { display: this.snap.board?.hostname || _('This router'), kind: 'gateway', vendor: _('This router') };
		});

		this.known = clients;

		(this.raw || []).forEach((r) => {
			/* nlbwmon books traffic it cannot tie to a host to 00:00:00:00:00:00 */
			const c = clients[r.mac];
			const app = this.appName(r.proto, r.port);
			const k = this.mode == 'clients' ? r.mac : app;
			const e = by[k] ??= this.mode == 'clients' ?
				{ id: k, mac: r.mac, name: c ? c.display : (r.mac == '00:00:00:00:00:00' ? _('Unattributed') : r.mac), kind: c ? c.kind : 'generic', dev: c?.dev,
				  ip: c?.ip, vendor: c?.vendor, apps: {}, conns: 0, rx: 0, tx: 0 } :
				{ id: k, name: app, proto: String(r.proto), port: r.port, apps: {}, conns: 0, rx: 0, tx: 0 };

			e.conns += r.conns;
			e.rx += r.rx;
			e.tx += r.tx;
			e.apps[this.mode == 'clients' ? app : r.mac] = (e.apps[this.mode == 'clients' ? app : r.mac] || 0) + r.rx + r.tx;
		});

		return Object.values(by).map((e) => Object.assign(e, { total: e.rx + e.tx, n: Object.keys(e.apps).length }));
	},

	/* IN03: the 10.6 Activity columns. Anchored by applications: Application,
	   Total Data (Traffic %), Download, Upload, Top Client, Clients;
	   anchored by clients the roles swap. Protocol, port and connection
	   counts stay available through Customize Columns. */
	columns(total) {
		const apps = this.mode != 'clients';
		const pct = (r) => total ? r.total / total * 100 : 0;

		return [
			apps ? { key: 'name', title: _('Application'), fixed: true, phone: true, cls: 'u-c-name' } :
				{ key: 'name', title: _('Client'), fixed: true, phone: true, action: true, cls: 'u-c-name', render: (r) => E('span', { 'class': 'u-name' }, [ cui.client(r, 20),
					E('span', { 'class': 'u-name-t' }, [ E('span', {}, [ r.name ]), E('span', { 'class': 'u-sub' }, [ r.ip || r.mac ]) ]) ]) },
			{ key: 'total', title: _('Total Data (Traffic %)'), render: (r) => `${data.fmtBytes(r.total)} (${pct(r).toFixed(pct(r) < 10 ? 1 : 0)}%)` },
			{ key: 'rx', title: _('Download'), cls: 'u-down', phone: true, render: (r) => data.fmtBytes(r.rx) },
			{ key: 'tx', title: _('Upload'), cls: 'u-up', render: (r) => data.fmtBytes(r.tx) },
			{ key: 'topname', title: apps ? _('Top Client') : _('Top Application'), value: (r) => this.top(r) },
			{ key: 'n', title: apps ? _('Clients') : _('Applications') },
			{ key: 'share', title: _('Share'), hidden: true, value: (r) => r.total, render: (r) => share(r.total, total) },
			apps ? { key: 'proto', title: _('Protocol'), hidden: true } : { key: 'ip', title: _('IP Address'), hidden: true },
			apps ? { key: 'port', title: _('Port'), hidden: true, render: (r) => r.port ? String(r.port) : '-' } : { key: 'vendor', title: _('Vendor'), hidden: true },
			{ key: 'conns', title: _('Tracked connection entries'), hidden: true }
		];
	},

	/* The biggest member (client for an application, application for a client). */
	top(r) {
		const keys = Object.keys(r.apps).sort((a, b) => r.apps[b] - r.apps[a]);

		if (!keys.length)
			return null;

		return this.mode == 'clients' ? keys[0] : (this.known?.[keys[0]]?.display || (keys[0] == '00:00:00:00:00:00' ? _('Unattributed') : keys[0]));
	},

	draw() {
		/* the anchor's own filter list (Clients or Applications), as in 10.6 */
		const groups = this.mode == 'clients' ?
			[ [ 'client', _('Clients'), (r) => r.name ], [ 'vendor', _('Vendor'), (r) => r.vendor ] ] :
			[ [ 'app', _('Applications'), (r) => r.name ], [ 'proto', _('Protocol'), (r) => r.proto ] ];
		const q = this.query;
		const all = this.rows();
		const searched = all.filter((r) => !q || [ r.name, r.ip, r.mac, r.proto, r.port ].some((v) => v != null && String(v).toLowerCase().indexOf(q) >= 0));
		const rows = searched.filter((r) => groups.every(([ id, , fn ]) => !this.filters[id] || this.filters[id].indexOf(fn(r)) >= 0));
		const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
		const total = sum('total');

		dom.content(this.groupsBox, groups.map(([ id, title, fn ]) => {
			const counts = {};

			searched.forEach((r) => { const v = fn(r); if (v != null) counts[v] = (counts[v] || 0) + 1; });

			const keys = Object.keys(counts).sort((a, b) => counts[b] - counts[a] || a.localeCompare(b)).slice(0, 12);

			return keys.length ? cui.group(`ins.${id}`, title, keys.map((k) => cui.check(k, counts[k], (this.filters[id] || []).indexOf(k) >= 0, (on) => {
				const f = (this.filters[id] || []).filter((x) => x != k);

				if (on) f.push(k);
				if (f.length) this.filters[id] = f; else delete this.filters[id];

				this.draw();
			}))) : '';
		}));

		const state = this.activityState();

		this.table.cols = this.columns(total);
		this.table.opts = {
			id: `ins-${this.mode}`, rowKey: 'id', noun: this.mode == 'clients' ? _('Clients') : _('Applications'),
			onclick: this.mode == 'clients' ? (r) => { location.href = L.url('admin/clients') + `#client=${r.mac}`; } : null,
			canOpen: (r) => r.mac != '00:00:00:00:00:00',
			noData: [ _('There is no traffic on this network.'), '' ],
			empty: state == 'ok' ? null : () => this.activityEmpty(state)
		};
		this.table.sort = cui.store(`cortex.sort.ins-${this.mode}`) || { key: 'total', dir: -1 };

		if (!this.table.cols.some((c) => c.key == this.table.sort.key))
			this.table.sort = { key: 'total', dir: -1 };

		this.table.shown = cui.store(`cortex.cols.ins-${this.mode}`);
		this.table.update(rows, q || Object.keys(this.filters).length);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
