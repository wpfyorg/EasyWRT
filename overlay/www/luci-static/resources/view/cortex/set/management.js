'use strict';
'require view';
'require uci';
'require ui';
'require rpc';
'require fs';
'require cortex.data as data';
'require cortex.set as set';
// Modified by EasyWRT on 2026-12-25; based on luci-cortex by dtechterminal.

/* Settings > Management.
 * Licensed to the public under the Apache License 2.0.
 */

const dependencies = rpc.declare({ object: 'easywrt', method: 'dependencies', expect: { missing: {} } });
const callIspSet = rpc.declare({ object: 'cortex.isp', method: 'set_settings', params: [ 'enabled' ], expect: { '': {} } });
const callUpdateStatus = rpc.declare({ object: 'easywrt.update', method: 'status' });
const callUpdateCheck = rpc.declare({ object: 'easywrt.update', method: 'check' });
const callUpdateInstall = rpc.declare({ object: 'easywrt.update', method: 'install' });
const callUpdateAuto = rpc.declare({ object: 'easywrt.update', method: 'set_auto', params: [ 'enabled' ] });
const callModeInventory = rpc.declare({ object: 'easywrt.addons', method: 'inventory' });
const callModeReview = rpc.declare({ object: 'easywrt.addons', method: 'mode_review', params: [ 'mode' ] });
const callModeApply = rpc.declare({ object: 'easywrt.addons', method: 'mode_apply', params: [ 'mode', 'confirm' ] });
const callFeatureReview = rpc.declare({ object: 'easywrt.addons', method: 'feature_review', params: [ 'feature' ] });
const callFeatureApply = rpc.declare({ object: 'easywrt.addons', method: 'feature_apply', params: [ 'feature', 'confirm' ] });
const callJobStatus = rpc.declare({ object: 'easywrt.addons', method: 'job_status', params: [ 'id' ] });
const callBackupList = rpc.declare({ object: 'easywrt.backup', method: 'list' });
const callBackupCreate = rpc.declare({ object: 'easywrt.backup', method: 'create', params: [ 'note' ] });
const callBackupDownload = rpc.declare({ object: 'easywrt.backup', method: 'download', params: [ 'id' ] });
const callBackupDelete = rpc.declare({ object: 'easywrt.backup', method: 'delete', params: [ 'id' ] });
const callBackupInspect = rpc.declare({ object: 'easywrt.backup', method: 'inspect', params: [ 'id' ] });
const callBackupRestore = rpc.declare({ object: 'easywrt.backup', method: 'restore', params: [ 'id' ] });

const FEATURE_NAMES = {
	live: _('Live traffic stream'), clients: _('Client identification'), activity: _('Traffic accounting'),
	history: _('Historical throughput'), measurements: _('Speed tests and latency'), channels: _('Channel AI'),
	protection: _('AdGuard Home connection packages'), protection_pairing: _('AdGuard Home router sign-in packages'),
	vpn: _('VPN server'), wifi_qr: _('WiFi QR codes'), offload: _('Speeds with hardware offloading')
};

const RELOAD_HINT = _('Run /etc/init.d/rpcd reload in a router terminal, or restart the router, then refresh this page.');
const RELOAD_FEATURES = [ 'protection', 'protection_pairing' ];
const MODE_LABEL = { router: _('Router only'), single: _('Single AP'), multiap: _('Multi AP') };
const MODE_DESC = {
	router: _('Core panel only. No Wi-Fi settings or access point management.'),
	single: _('Local Wi-Fi settings for this router. No access point management.'),
	multiap: _('Wi-Fi settings and a controller to pair and manage access points.')
};

function uiMode(value) {
	if (value === 'router' || value === 'single' || value === 'multiap') return value;
	if (value === 'core') return 'router';
	if (value === 'wifi') return 'single';
	return null;
}

function versionParts(value) {
	const m = /^([0-9]{1,5})\.([0-9]{1,5})\.([0-9]{1,5})-r([0-9]{1,5})$/.exec(String(value || '').trim());
	return m ? m.slice(1).map(Number) : null;
}

function cmpVersion(a, b) {
	const x = versionParts(a), y = versionParts(b);
	if (!x || !y) return null;
	for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
	return 0;
}

function cleanText(value) {
	return typeof value === 'string' ? value.trim() : '';
}

function textList(value) {
	return Array.isArray(value) ? value.map(cleanText).filter(Boolean) : [];
}

function jobObject(raw) {
	if (!raw || typeof raw !== 'object') return null;
	const job = raw.job && typeof raw.job === 'object' ? raw.job : raw;
	if (!job || typeof job !== 'object') return null;
	const out = Object.assign({}, job);
	if (job.result && typeof job.result === 'object') Object.assign(out, job.result, { job });
	return out;
}

function jobDone(job) {
	return !!job && (job.done === true || [ 'done', 'completed', 'complete', 'failed', 'error' ].includes(job.status));
}

function jobProgress(job) {
	if (!job) return _('Applying changes…');
	const msg = cleanText(job.message) || cleanText(job.progress);
	if (msg) return msg;
	if (Array.isArray(job.steps) && job.steps.length) {
		const cur = job.steps.find((s) => s && (s.status === 'running' || s.status === 'pending')) || job.steps[job.steps.length - 1];
		if (cur && cleanText(cur.text)) return cleanText(cur.text);
	}
	if (typeof job.percent === 'number' && Number.isFinite(job.percent))
		return _('Applying changes… %d%%').format(Math.round(job.percent));
	return _('Applying changes…');
}

function isAcceptedJob(raw) {
	return !!raw && typeof raw === 'object' && raw.ok === true && raw.accepted === true &&
		raw.job && typeof raw.job === 'object' && cleanText(raw.job.id);
}

function completedModeSteps(raw) {
	if (!raw || typeof raw !== 'object') return [];
	if (Array.isArray(raw.results))
		return raw.results.filter((r) => r && r.ok === true && cleanText(r.id))
			.map((r) => ({ id: cleanText(r.id), action: r.action === 'remove' ? 'remove' : 'install' }));
	if (Array.isArray(raw.applied))
		return raw.applied.map(cleanText).filter(Boolean).map((id) => ({ id, action: 'install' }));
	return [];
}

function normalizeModeReview(raw, target) {
	const src = raw && typeof raw === 'object' ? raw : {};
	const items = Array.isArray(src.items) ? src.items.filter((x) => x && typeof x === 'object').map((x) => {
		const action = [ 'install', 'remove', 'keep' ].includes(x.action) ? x.action : null;
		if (!action) return null;
		const id = cleanText(x.id);
		return { id, name: cleanText(x.name) || id || _('Package'), action, reason: cleanText(x.reason) };
	}).filter(Boolean) : [];
	const ok = src.ok !== false;
	return {
		ok,
		current: uiMode(src.current),
		target: uiMode(src.target) || target,
		items,
		install_ids: textList(src.install_ids),
		remove_ids: textList(src.remove_ids),
		blockers: textList(src.blockers),
		warnings: textList(src.warnings),
		can_apply: ok && src.can_apply === true,
		reason: cleanText(src.reason) || null,
		operation: cleanText(src.operation) || 'mode'
	};
}

async function routeWritable(path) {
	if (typeof set?.canWrite == 'function') return set.canWrite(path);
	if (typeof L != 'undefined' && typeof L.hasViewPermission == 'function' && L.hasViewPermission() === false) return false;
	if (typeof ui == 'undefined' || !ui.menu || typeof ui.menu.load != 'function') return true;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false && node.readonly !== true;
	} catch (e) { return false; }
}

function getLoader() {
	if (typeof L != 'undefined' && L && typeof L.require == 'function') return L;
	if (typeof window != 'undefined' && window.L && typeof window.L.require == 'function') return window.L;
	return null;
}

async function routeAllowed(path) {
	if (typeof ui == 'undefined' || !ui.menu || typeof ui.menu.load != 'function') return true;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false;
	} catch (e) { return false; }
}

async function probeFeatureModules() {
	const L = getLoader();
	if (!L) return null;
	const load = (name, has) => {
		let pending;
		try { pending = L.require(name); } catch (e) { return Promise.resolve(false); }
		return Promise.resolve(pending).catch(() => null).then((mod) => !!(mod && has(mod)));
	};
	const [ activity, history, latency, speedtest, chanai, wifiRoute, chanaiRoute, internetRoute ] = await Promise.all([
		load('cortex.nlbw', (m) => typeof m.periods == 'function' && typeof m.names == 'function'),
		load('cortex.history', (m) => !!m),
		load('cortex.latency', (m) => typeof m.status == 'function' && typeof m.settings == 'function'),
		load('cortex.speedtest', (m) => typeof m.schedule == 'function' && typeof m.history == 'function'),
		load('cortex.chanai', (m) => typeof m.status == 'function'),
		routeAllowed([ 'admin', 'wifi' ]),
		routeAllowed([ 'admin', 'wifi', 'chanai' ]),
		routeAllowed([ 'admin', 'settings', 'internet' ])
	]);
	return {
		live: true, clients: true,
		activity, history,
		measurements: (latency || speedtest) && internetRoute,
		channels: chanai && wifiRoute && chanaiRoute,
		protection: true, protection_pairing: true
	};
}

return view.extend({
	async load() {
		this.featureAvail = await probeFeatureModules();
		return Promise.all([ set.useStyles(), set.loadOpt([ 'system', 'luci', 'dropbear' ]), set.timezones(), set.countries(), data.info(), data.board(), data.isp(null), L.resolveDefault(dependencies(), {}), L.resolveDefault(callUpdateStatus(), null),
			routeWritable([ 'admin', 'wifi' ]), routeWritable([ 'admin', 'settings', 'onboarding' ]),
			Promise.resolve().then(() => callModeInventory()).catch(() => null), routeWritable([ 'admin', 'settings', 'management' ]) ]);
	},

	render([ , , zones, cl, info, board, isp, missing, updateStatus, wifiWritable, onboardingWritable, modeInventory, managementWritable ]) {
		this.missing = missing && typeof missing === 'object' && missing.missing && typeof missing.missing === 'object' ? missing.missing : missing;
		this.wifiWritable = wifiWritable !== false;
		this.onboardingWritable = onboardingWritable !== false;
		this.managementWritable = managementWritable !== false;
		this.inv = modeInventory && typeof modeInventory === 'object' ? modeInventory : null;
		this.modeInvError = !this.inv || !uiMode(this.inv.mode);
		this.currentMode = this.inv ? uiMode(this.inv.mode) : null;
		this.modeTarget = this.currentMode || 'router';
		this.modeReview = null;
		this.modeReviewError = null;
		this.modeReviewLoading = false;
		this.modeApplying = false;
		this.modeJob = null;
		this.modeResult = null;
		this.modeSeq = 0;
		this.modeFocus = this.modeInvError ? 'alert' : null;
		this.modeBody = null;
		this.featureState = {};
		this.featureBusy = null;
		this.featureNotice = null;
		this.featureBody = null;
		this.unavailableRoutes = new Set();
		this.upd = { status: updateStatus || null, checking: false, saving: false, error: null, poll: null, busy: false };
		this.zones = zones || {};
		this.isp = typeof isp?.enabled == 'boolean' ? isp : null;
		this.info = info || {};
		this.board = board || {};
		this.countries = cl || [];
		this.warning = document.getElementById('u-nopw') ? this.passwordWarning() : null;
		this.pw = this.password();
		this.pwToggle = E('button', { type: 'button', class: 'u-mgmt-toggle', 'aria-controls': 'u-admin-password',
			click: () => {
				if (this.pw.hidden) {
					location.hash = 'password';
					return;
				}
				if (location.hash == '#password') history.replaceState(null, '', location.pathname + location.search);
				this.showPassword(false);
				this.pwToggle.focus();
			}
		});
		this.showPassword(location.hash == '#password' || (!!this.warning && !location.hash));

		this.root = E('div', { class: 'u-set u-mgmt' }, [
			E('div', { class: 'u-mgmt-title' }, [
				E('h2', {}, [ _('Management') ]),
				this.onboardingWritable !== false ? E('a', { class: 'btn cbi-button-action u-mgmt-setup', href: L.url('admin/settings/onboarding') }, [ _('Guided setup') ]) : '',
				this.board.model ? E('span', {}, [ this.board.model ]) : ''
			]),
			E('div', { class: 'u-mgmt-grid' }, [
				E('div', { class: 'u-mgmt-settings' }, [
					E('section', { 'data-sec': 'password' }, [
						E('div', { class: 'u-mgmt-line' }, [ E('h2', {}, [ _('Administrator password') ]),
							this.managementWritable !== false ? this.pwToggle : '' ]),
						this.warning || '', this.pw
					]),
					this.networkSetup(),
					this.updates(),
					this.general(),
					E('section', {}, [ E('h2', {}, [ _('Preferences') ]), this.preferences() ])
				]),
				E('div', { class: 'u-mgmt-side' }, [ this.memory(), this.features(), this.backups(), this.controls() ])
			])
		]);
		window.addEventListener('hashchange', () => this.jump());
		requestAnimationFrame(() => this.jump());

		return this.root;
	},

	showPassword(open) {
		if (this.managementWritable === false) {
			this.pw.hidden = false;
			return;
		}
		if (!open) this.clearPassword();
		this.pw.hidden = !open;
		this.pwToggle.setAttribute('aria-expanded', String(open));
		this.pwToggle.textContent = open ? _('Cancel') : this.warning ? _('Set Password') : _('Change Password');
	},

	jump() {
		if (location.hash == '#password') {
			this.showPassword(true);
			this.root.scrollIntoView({ block: 'start' });
			const input = this.pw.querySelector('input');
			if (input) input.focus({ preventScroll: true });
			return;
		}

		const id = { '#backups': 'backups', '#maintenance': 'controls', '#updates': 'updates' }[location.hash];
		if (!this.pw.hidden && (id || !this.warning)) {
			this.showPassword(false);
			if (!id && this.managementWritable !== false) this.pwToggle.focus();
		}
		if (id) this.root.querySelector(`[data-sec="${id}"]`)?.scrollIntoView({ block: 'start' });
	},

	memory() {
		const m = this.info.memory, r = this.info.root;
		if (!m?.total) return '';

		const meter = (name, total, free, cache = 0) => {
			const used = Math.max(0, total - free);
			const part = (cls, n) => E('span', { class: cls, style: `width:${Math.min(100, n * 100 / total)}%` });
			return E('div', { class: 'u-mgmt-meter' }, [
				E('div', { class: 'u-mgmt-line' }, [
					E('strong', {}, [ name ]), _('%s of %s').format(data.fmtBytes(used), data.fmtBytes(total))
				]),
				E('div', { class: 'u-mem', 'aria-hidden': 'true' }, [ part('u-mem-used', used), part('u-mem-cache', cache) ]),
				E('p', {}, [ _('%s free').format(data.fmtBytes(free)), cache ? _(' · %s cached').format(data.fmtBytes(cache)) : '' ])
			]);
		};
		/* MemAvailable includes reclaimable cache. Storage values are in KiB. */
		const cache = Math.min((m.buffered || 0) + (m.cached || 0), m.available ?? m.total);
		const free = m.available ?? Math.min(m.total, (m.free || 0) + cache);
		const meters = [ meter(_('RAM'), m.total, free, cache) ];
		if (r?.total) meters.push(meter(_('Storage'), r.total * 1024, (r.avail ?? r.free) * 1024));
		return set.box(_('Memory and storage'), null, meters, null, 'mgmt-mem');
	},

	general() {
		if (this.managementWritable === false)
			return set.box(_('Router settings'), null, [ E('p', { class: 'u-muted' }, [ _('Changing router settings requires administrator write access.') ]) ]);
		const sys = uci.sections('system', 'system')[0] || {};
		const ntp = uci.get('system', 'ntp') || {};
		const f = new set.Form();
		const zn = Object.keys(this.zones).sort();
		/* the WiFi country of every radio and the LuCI language. Radios that
		 * disagree show '*' until a country is picked, which then goes to all */
		const radios = this.wifiWritable !== false ? uci.sections('wireless', 'wifi-device') : [];
		const ccs = [ ...new Set(radios.map((d) => d.country || '')) ];
		const cl = set.countryChoices(this.countries);
		const cc = ccs.length > 1 ? (cl.length ? '*' : '') : ccs[0] || '';
		const lang = uci.get('luci', 'main') ? uci.get('luci', 'main', 'lang') || 'auto' : null;
		const langs = Object.entries(Object.assign({ en: 'English' }, uci.get('luci', 'languages'))).filter(([ k ]) => k[0] != '.');
		const ssh = uci.sections('dropbear', 'dropbear');
		const sshOn = ssh.some((d) => d.enable != '0');

		const currentZone = sys.zonename || 'UTC';
		if (!zn.includes(currentZone)) zn.unshift(currentZone);

		f.input('hostname', _('Router name'), sys.hostname || '', { validate: (v) => set.vHost(v) });
		f.select('zonename', _('Time zone'), currentZone, zn.map((z) => [ z, z.replace(/_/g, ' ') ]));
		if (radios.length && cl.length)
			f.select('country', _('Country or region'), cc, [ [ '', _('Not set') ] ].concat(cc == '*' ? [ [ cc, _('Different on each radio') ] ] : [],
				cc && cc != '*' && !cl.some(([ k ]) => k == cc) ? [ [ cc, cc ] ] : [], cl),
				{ help: _('Sets WiFi channels and transmit power for all radios.') });
		else if (radios.length)
			f.input('country', _('Country or region'), cc, { placeholder: 'IN',
				validate: (v) => set.vCountry(v) });
		if (lang != null)
			f.select('lang', _('Language'), lang, [ [ 'auto', _('Same as this browser') ] ].concat(langs));
		f.check('ntp', _('Time sync'), ntp.enabled != '0', _('Set automatically (NTP)'), { toggle: true });
		const servers = E('textarea', { rows: 4, 'aria-label': _('Time servers'), placeholder: _('One server per line'),
			spellcheck: 'false', input: () => f.changed() }, [ L.toArray(ntp.server).join('\n') ]);
		f.add({ key: 'servers', ctl: servers, show: (v) => v.ntp, get: () => servers.value.split(/\s+/).filter(Boolean),
			validate: (v) => v.length ? null : _('Enter at least one server.') }, _('Time servers'));
		f.check('ntpd', _('Local time server'), ntp.enable_server == '1', _('Answer time requests from local devices'), { toggle: true, show: (v) => v.ntp });
		if (ssh.length)
			f.check('ssh', _('SSH'), sshOn, _('Allow SSH access'), { toggle: true, help: _('Turning this off also blocks SSH key logins.') });

		const generalSections = [ [ 'system', sys['.name'] ], [ 'system', 'ntp' ], [ 'luci', 'main' ],
			...radios.map((d) => [ 'wireless', d['.name'] ]), ...ssh.map((d) => [ 'dropbear', d['.name'] ]) ].filter((s) => s[1] != null);
		const general = set.editor({
			flat: true, title: _('Router settings'), savingLabel: _('Saving…'), section: generalSections,
			form: f,
			back: () => { [ 'system', 'dropbear', 'luci', 'wireless' ].forEach((c) => uci.unload(c)); Promise.all([ uci.load('system'), set.quiet(uci.load('dropbear'), null),
				set.quiet(uci.load('luci'), null), set.quiet(uci.load('wireless'), null) ]).then(() => general.replaceWith(this.general())); },
			save: (v) => {
				const sid = sys['.name'];

				set.put('system', sid, 'hostname', v.hostname);

				if (this.wifiWritable !== false && v.country != null && v.country != cc)
					radios.forEach((d) => set.put('wireless', d['.name'], 'country', v.country));

				if (v.lang != null && v.lang != lang)
					set.put('luci', 'main', 'lang', v.lang);

				if (v.zonename != currentZone) {
					set.put('system', sid, 'zonename', v.zonename);
					set.put('system', sid, 'timezone', this.zones[v.zonename]?.tzstring || 'UTC0');
				}

				if (v.ssh != null && v.ssh != sshOn)
					ssh.forEach((d) => set.put('dropbear', d['.name'], 'enable', v.ssh ? (d.enable == '1' ? '1' : null) : '0'));

				if (!uci.get('system', 'ntp'))
					uci.add('system', 'timeserver', 'ntp');

				set.put('system', 'ntp', 'enabled', v.ntp ? (ntp.enabled == '1' ? '1' : null) : '0');
				set.put('system', 'ntp', 'server', v.ntp ? v.servers : L.toArray(ntp.server));
				set.put('system', 'ntp', 'enable_server', v.ntp && v.ntpd ? '1' : (ntp.enable_server == '0' ? '0' : null));
			}
		});

		return general;
	},

	features() {
		this.featureBody = E('div', { class: 'u-feat-body' });
		this.drawFeatures();
		return set.box(_('Feature dependencies'), null, [ this.featureBody ], null, 'easywrt-features');
	},

	featurePackages(raw, fallback) {
		const list = [];
		if (Array.isArray(raw?.missing)) list.push(...raw.missing);
		if (Array.isArray(raw?.packages)) list.push(...raw.packages);
		const names = list.map((p) => typeof p === 'string' ? cleanText(p)
			: cleanText(p?.name || p?.package || p?.id)).filter(Boolean);
		const unique = [ ...new Set(names) ];
		return unique.length ? unique : textList(fallback);
	},

	featureReason(raw, fallback) {
		const blockers = textList(raw?.blockers);
		const reason = cleanText(raw?.reason) || blockers[0] || cleanText(raw?.error) || fallback;
		return [ reason, ...blockers.filter((b) => b !== reason) ].filter(Boolean).join(' ');
	},

	featureAlternative() {
		return E('p', { class: 'u-muted' }, [
			_('Use Settings > Software or the standard package manager to install these packages. '),
			E('a', { class: 'u-link', href: L.url('admin/system/package-manager') }, [ _('Manage software') ])
		]);
	},

	clientidHidden() {
		const pkgs = Array.isArray(this.inv?.packages) ? this.inv.packages : null;
		if (!pkgs || !pkgs.length) return false;
		const newIds = [ 'traffic', 'latency', 'storage', 'cloud', 'history', 'sqm', 'parental', 'clientid', 'chanai', 'dns-activity', 'analytics' ];
		if (!pkgs.some((p) => p && newIds.includes(p.id))) return false;
		const p = pkgs.find((x) => x && x.id === 'clientid');
		return !(p && (p.installed === true || p.state === 'installed' || p.action === 'open' ||
			p.action === 'setup' || p.state === 'broken' || p.broken === true));
	},

	featureVisible(id) {
		if (!this.featureAvail) return true;
		if (this.featureAvail[id] === false) return false;
		if (id === 'clients' && this.clientidHidden()) return false;
		return true;
	},

	drawFeatures() {
		if (!this.featureBody) return;
		const missing = this.missing && typeof this.missing === 'object' ? this.missing : {};
		const state = this.featureState || (this.featureState = {});
		const rows = [];
		for (const [ id, name ] of Object.entries(FEATURE_NAMES)) {
			if (!this.featureVisible(id))
				continue;
			if ((id === 'protection' || id === 'protection_pairing' || id === 'vpn' || id === 'wifi_qr' || id === 'offload') && !Object.prototype.hasOwnProperty.call(missing, id))
				continue;
			const absent = missing[id];
			const hasMissing = Array.isArray(absent) && absent.length > 0;
			const text = !Array.isArray(absent) ? _('Unknown') : hasMissing ? _('Needs extra packages') : _('Packages installed');
			const row = E('div', { class: 'u-mgmt-line', 'data-feature': id }, [
				E('span', {}, [ name ]),
				E('span', { class: hasMissing ? 'u-warn' : 'u-muted' }, [
					text,
					hasMissing ? E('span', { class: 'u-muted', style: 'display:block;font-size:12px' }, [ _('Packages: %s').format(absent.join(', ')) ]) : ''
				])
			]);
			const extras = [];
			if (hasMissing) {
				const st = state[id] || {};
				if (this.managementWritable !== false && !st.blocked) {
					extras.push(E('div', { class: 'u-mgmt-actions' }, [
						E('button', { type: 'button', class: 'btn', 'data-feature-action': 'install', 'data-feature': id,
							disabled: st.busy || !!this.featureBusy ? '' : null,
							click: () => this.installFeature(id) }, [ st.busy ? _('Installing…') : _('Install required packages') ])
					]));
				}
				if (st.status) extras.push(E('p', { class: 'u-muted', role: 'status' }, [ st.status ]));
				if (st.blocked) {
					extras.push(E('p', { class: 'u-warn', role: 'alert' }, [ this.featureReason({ reason: st.reason, blockers: st.blockers }, _('Installing these packages is not available right now.')) ]));
					extras.push(this.featureAlternative());
				} else if (this.managementWritable === false) {
					extras.push(this.featureAlternative());
				}
			}
			rows.push(E('div', {}, [ row, ...extras ]));
		}
		if (this.featureNotice) {
			rows.push(E('p', { class: this.featureNotice.tone, role: this.featureNotice.tone === 'u-warn' ? 'alert' : 'status' }, [ this.featureNotice.text ]));
			if (this.featureNotice.alternative) rows.push(this.featureAlternative());
		}
		rows.push(E('p', {}, [ _('Installed packages may still need a running service or compatible radio. History requires accounting and interface statistics.') ]));
		if (Object.values(missing).some((list) => Array.isArray(list) && list.length))
			rows.push(E('p', { class: 'u-warn' }, [ _('Restart the router after installing missing packages.') ]));
		rows.push(E('a', { class: 'u-link', href: L.url('admin/system/package-manager') }, [ _('Manage software') ]));
		this.featureBody.replaceChildren(...rows);
	},

	async refreshDependencies() {
		if (typeof dependencies !== 'function') return false;
		try {
			const raw = await dependencies();
			const missing = raw && typeof raw === 'object' && raw.missing && typeof raw.missing === 'object' ? raw.missing : raw;
			if (missing && typeof missing === 'object') {
				this.missing = missing;
				return true;
			}
		} catch (e) {}
		return false;
	},

	async installFeature(id) {
		if (this.managementWritable === false) return;
		const state = this.featureState || (this.featureState = {});
		const st = state[id] || (state[id] = {});
		if (st.busy || this.featureBusy) return;
		this.featureBusy = id;
		st.busy = true;
		st.blocked = false;
		st.status = null;
		st.reason = null;
		st.blockers = [];
		this.featureNotice = null;
		this.drawFeatures();
		let raw = null;
		const missing = typeof callFeatureReview !== 'function';
		let failed = false;
		if (!missing) {
			try { raw = await callFeatureReview(id); } catch (e) { failed = true; }
		}
		st.busy = false;
		this.featureBusy = null;
		if (missing) {
			st.blocked = true;
			st.reason = _('Installing packages from this page is not available on this router.');
			this.drawFeatures();
			return;
		}
		if (failed || !raw || typeof raw !== 'object') {
			st.blocked = false;
			st.reason = null;
			st.blockers = [];
			this.featureNotice = {
				tone: 'u-warn', alternative: true,
				text: failed ? _('Could not check the required packages. Check the router connection and try again.')
					: _('Could not check the required packages. Try again.')
			};
			this.drawFeatures();
			return;
		}
		if (raw.ok === false || raw.can_apply !== true) {
			st.blocked = true;
			st.reason = cleanText(raw.reason);
			st.blockers = textList(raw.blockers);
			if (!st.reason && !st.blockers.length)
				st.reason = _('Installing these packages is not available right now.');
			this.drawFeatures();
			return;
		}
		const packages = this.featurePackages(raw, this.missing?.[id]);
		this.drawFeatures();
		const warnings = textList(raw.warnings);
		const steps = Array.isArray(raw.steps) ? raw.steps.map((s) => cleanText(s?.detail)).filter(Boolean) : [];
		ui.showModal(_('Install required packages?'), [
			E('p', {}, [ packages.length ? _('Only these packages will be installed: %s.').format(packages.join(', '))
				: _('Only the missing packages for this feature will be installed.') ]),
			E('p', {}, [ _('No settings or services will be changed.') ]),
			...warnings.map((w) => E('p', { class: 'u-warn' }, [ w ])),
			...(steps.length ? [ E('p', { class: 'u-muted' }, [ steps.join(' ') ]) ] : []),
			E('div', { class: 'button-row' }, [
				E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Cancel') ]),
				E('button', { type: 'button', class: 'btn cbi-button-positive',
					click: () => { ui.hideModal(); this.applyFeature(id); } }, [ _('Install packages') ])
			])
		]);
	},

	async applyFeature(id) {
		if (this.managementWritable === false) return;
		const state = this.featureState || (this.featureState = {});
		const st = state[id] || (state[id] = {});
		if (st.busy || this.featureBusy) return;
		this.featureBusy = id;
		st.busy = true;
		st.status = _('Installing packages…');
		st.blocked = false;
		st.reason = null;
		st.blockers = [];
		this.featureNotice = null;
		this.drawFeatures();
		let failure = null;
		let succeeded = false;
		let reloadNeeded = false;
		const reloadFeature = RELOAD_FEATURES.includes(id);
		const missing = typeof callFeatureApply !== 'function';
		if (missing) {
			failure = _('Installing packages from this page is not available on this router.');
		} else {
			try {
				let raw = await callFeatureApply(id, true);
				if (!raw || raw.ok !== true) {
					failure = this.featureReason(raw, _('The router could not install these packages.'));
					if (reloadFeature && (raw?.error === 'reload_failed' || /rpcd|reload/i.test(failure)))
						reloadNeeded = true;
				} else if (raw.accepted === true) {
					const job = raw.job && typeof raw.job === 'object' ? raw.job : null;
					if (!job || !cleanText(job.id)) {
						failure = _('The router accepted the change but did not return a job to follow. Refresh the page to check the result.');
					} else {
						const final = await this.pollJob(cleanText(job.id), (j) => {
							st.status = jobProgress(j);
							this.drawFeatures();
						});
						if (!final || final.ok !== true) {
							const blockers = textList(final?.blockers);
							const reason = cleanText(final?.reason) || blockers[0] || _('The packages were not installed.');
							failure = [ reason, ...blockers.filter((b) => b !== reason) ].filter(Boolean).join(' ');
							if (reloadFeature && (final?.error === 'reload_failed' || final?.reloaded === false ||
								final?.result?.reloaded === false || /rpcd|reload/i.test(failure)))
								reloadNeeded = true;
						} else {
							succeeded = true;
							if (reloadFeature && (final.reloaded === false || final.result?.reloaded === false))
								reloadNeeded = true;
						}
					}
				} else if (raw.applied === true) {
					succeeded = true;
				} else {
					failure = _('The router did not confirm that the packages were installed.');
				}
			} catch (e) {
				failure = _('Could not reach the router. Check the connection and try again.');
			}
		}
		const refreshed = await this.refreshDependencies();
		this.featureBusy = null;
		st.busy = false;
		st.status = null;
		if (succeeded && refreshed) {
			const still = Array.isArray(this.missing?.[id]) ? this.missing[id].filter(Boolean) : [];
			if (still.length) {
				failure = _('Install finished, but these packages are still missing: %s.').format(still.join(', '));
				if (reloadFeature) reloadNeeded = true;
			}
		}
		if (failure) this.featureNotice = { tone: 'u-warn', text: failure + (reloadNeeded ? ' ' + RELOAD_HINT : ''), alternative: true };
		else if (reloadNeeded) this.featureNotice = { tone: 'u-warn', text: _('Required packages installed.') + ' ' + RELOAD_HINT };
		else this.featureNotice = { tone: 'u-ok', text: _('Required packages installed.') };
		this.drawFeatures();
	},

	saveArchive(blob, download) {
		const href = URL.createObjectURL(blob);
		const a = E('a', { href, download, style: 'display:none' });
		try {
			document.body.appendChild(a);
			a.click();
		} finally {
			a.remove();
			setTimeout(() => URL.revokeObjectURL(href), 1000);
		}
	},

	backups() {
		const download = async (ev) => {
			if (this.managementWritable === false) return;
			const button = ev.currentTarget;
			button.disabled = true;
			try {
				const blob = await fs.exec_direct('/usr/libexec/easywrt-backup', [], 'blob');
				if (!blob?.size) throw Error();
				this.saveArchive(blob, 'backup.tar.gz');
			} catch {
				ui.addNotification(null, E('p', {}, [ _('Could not download the backup. Try again when no other backup is running.') ]));
			} finally {
				button.disabled = false;
			}
		};

		this.snap = { loaded: false, available: false, list: [], max: 5, free_kb: null, busy: null, busyId: null, note: '', error: null, status: null, recovery: null };
		this.snapBody = E('div', { class: 'u-snap', hidden: '' });

		const writable = this.managementWritable !== false;
		const box = set.box(_('Backups'), null, [
			E('p', {}, [ _('Backups are manual. Download a copy to this device. Restoring a backup restarts the router.') ]),
			writable ? E('div', { class: 'u-mgmt-actions' }, [
				E('button', { type: 'button', class: 'btn', click: download }, [ _('Download backup') ]),
				E('a', { class: 'btn', href: L.url('admin/system/flash') }, [ _('Restore from backup') ])
			]) : E('p', { class: 'u-muted' }, [ _('Backups and restores require administrator write access.') ]),
			this.snapBody
		]);
		box.dataset.sec = 'backups';
		this.loadSnapshots();
		return box;
	},

	snapError(code) {
		const text = {
			recursive_config: _('Cannot save a snapshot because sysupgrade includes the backup folder.'),
			low_space: _('Not enough free space on router flash to save a snapshot.'),
			sysupgrade_missing: _('Backup tool is not available on this router.'),
			sysupgrade_failed: _('Could not create the configuration snapshot.'),
			empty_archive: _('The snapshot archive was empty.'),
			too_large: _('This snapshot is too large to download here. Use Download backup for a copy of the current settings.'),
			not_found: _('That snapshot is no longer on the router.'),
			recovery_needed: _('This snapshot is needed to recover an unfinished restore, so it cannot be deleted.'),
			busy: _('Another snapshot operation is already in progress.')
		};
		return text[code] || _('Could not complete the snapshot request.');
	},

	restoreError(code) {
		const text = {
			invalid_id: _('That snapshot is not valid.'),
			not_found: _('That snapshot is no longer on the router.'),
			invalid_file: _('This snapshot file is damaged or has unsafe permissions.'),
			too_large: _('This snapshot is too large to restore safely.'),
			invalid_archive: _('This file is not a readable configuration snapshot.'),
			unsafe_archive: _('This snapshot contains unsafe file paths, device files, or links that point outside the settings folders, so it was not restored.'),
			model_mismatch: _('This snapshot was made for a different router model.'),
			model_unknown: _('This snapshot does not record which router it was made on, so it cannot be restored safely. Download it and restore it from the LuCI flash page instead.'),
			model_unavailable: _('This router does not report its model, so snapshots cannot be restored safely.'),
			snapshot_failed: _('Could not save a snapshot of the current settings, so nothing was restored.'),
			storage: _('The router could not prepare the restore, so nothing was restored.'),
			inspect_failed: _('Could not check the snapshot on the router.'),
			sysupgrade_missing: _('Restore tool is not available on this router.'),
			reboot_missing: _('The router restart command is not available, so nothing was restored.'),
			recovery_unavailable: _('The router could not prepare recovery, so nothing was changed.'),
			recovery_needed: this.snap?.recovery?.failed
				? _('Automatic repair stopped after two attempts. Settings may be incomplete. Restore a snapshot below to replace the recovery marker.')
				: _('Restart the router to finish the repair.'),
			low_space: _('Not enough free space on router flash to restore this snapshot safely, so nothing was restored.'),
			busy: _('Another snapshot operation is already in progress.')
		};
		return text[code] || _('Could not restore the snapshot.');
	},

	snapDate(ts, fallback) {
		if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return fallback || '';
		const d = new Date(ts * 1000);
		const pad = (n) => String(n).padStart(2, '0');
		return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
	},

	async loadSnapshots(isRefresh) {
		if (typeof callBackupList !== 'function') return false;
		let res = null;
		try { res = await callBackupList(); } catch { res = null; }
		if (!res || typeof res !== 'object' || res.ok !== true || !Array.isArray(res.snapshots)) {
			if (res?.error === 'directory' && this.managementWritable !== false) {
				this.snap.available = false;
				this.snap.directoryError = true;
				this.drawSnapshots();
			} else if (!isRefresh) {
				this.snap.loaded = true;
				this.snap.available = false;
				this.drawSnapshots();
			}
			return false;
		}
		this.snap.loaded = true;
		this.snap.available = true;
		this.snap.directoryError = false;
		this.snap.list = res.snapshots;
		this.snap.max = typeof res.max_snapshots === 'number' && res.max_snapshots > 0 ? res.max_snapshots : 5;
		this.snap.free_kb = typeof res.free_kb === 'number' ? res.free_kb : null;
		this.snap.recovery = res.recovery && res.recovery.failed === true && typeof res.recovery.backup_id === 'string'
			? res.recovery : null;
		this.drawSnapshots();
		if (res.restore && typeof res.restore === 'object' && this.snap.busy !== 'restore')
			this.resumeRestoreJob(res.restore);
		return true;
	},

	drawSnapshots() {
		if (!this.snapBody) return;
		if (this.snap?.directoryError) {
			this.snapBody.hidden = false;
			this.snapBody.replaceChildren(E('p', { class: 'u-warn', role: 'alert' }, [
				_('Cannot access saved snapshots. Check that /etc/easywrt-backups is a directory owned by root with permissions 0700.')
			]));
			return;
		}
		if (!this.snap || !this.snap.available) {
			this.snapBody.hidden = true;
			this.snapBody.replaceChildren();
			return;
		}
		this.snapBody.hidden = false;
		const list = Array.isArray(this.snap.list) ? this.snap.list : [];
		const max = this.snap.max || 5;
		const writable = this.managementWritable !== false;
		const busy = !!this.snap.busy;
		const busyOp = this.snap.busy;
		const busyId = this.snap.busyId;
		const nodes = [
			E('div', { class: 'u-mgmt-line u-snap-head' }, [
				E('strong', {}, [ _('Saved snapshots') ]),
				E('span', { class: 'u-muted' }, [ _('%d of %d').format(list.length, max) ])
			]),
			E('p', {}, [ _('Up to %d configuration snapshots can be saved on router flash. Snapshots include passwords and keys.').format(max) ])
		];

		if (writable) {
			const noteInput = E('input', {
				type: 'text', class: 'cbi-input-text', maxlength: '80',
				placeholder: _('Before VLAN change'), 'aria-label': _('Snapshot note'),
				value: this.snap.note || '', disabled: busy ? '' : null,
				input: (ev) => { this.snap.note = ev.currentTarget.value; },
				keydown: (ev) => {
					if (ev.key === 'Enter') {
						ev.preventDefault();
						this.createSnapshot();
					}
				}
			});
			nodes.push(E('div', { class: 'u-snap-form' }, [
				noteInput,
				E('button', { type: 'button', class: 'btn', 'data-snap-action': 'create',
					disabled: busy ? '' : null, click: () => this.createSnapshot() },
					[ busyOp === 'create' ? _('Saving…') : _('Save snapshot') ])
			]));
		}

		if (this.snap.recovery)
			nodes.push(E('div', { class: 'u-sinfo warn', role: 'alert' }, [
				data.icon('triangle-alert'),
				E('span', {}, [ _('The router stopped trying to put back the safety snapshot %s after two attempts. Settings may be incomplete. Restore a snapshot below to replace the recovery marker.').format(cleanText(this.snap.recovery.backup_id)) ])
			]));
		if (this.snap.error)
			nodes.push(E('div', { class: 'u-sinfo warn', role: 'alert' }, [
				data.icon('triangle-alert'),
				E('span', {}, [ this.snap.error ])
			]));
		else if (this.snap.status)
			nodes.push(E('div', { class: 'u-sinfo ok', role: 'status' }, [
				data.icon('check'),
				E('span', {}, [ this.snap.status ])
			]));

		if (!list.length) {
			nodes.push(E('p', { class: 'u-muted' }, [ _('No snapshots saved yet.') ]));
		} else {
			nodes.push(E('ul', { class: 'u-snap-list' }, list.map((s) => {
				const note = cleanText(s.note);
				const rowNodes = [
					E('div', { class: 'u-mgmt-line' }, [
						E('strong', {}, [ this.snapDate(s.created, s.id) ]),
						E('span', { class: 'u-muted u-snap-size' }, [ data.fmtBytes(s.size || 0) ])
					])
				];
				if (note) rowNodes.push(E('div', { class: 'u-snap-note' }, [ note ]));
				if (writable) {
					rowNodes.push(E('div', { class: 'u-slinks u-snap-actions' }, [
						E('button', { type: 'button', class: 'u-link', 'data-snap-action': 'restore',
							'data-snapshot-id': s.id, disabled: busy ? '' : null,
							click: (ev) => this.confirmRestoreSnapshot(s, ev.currentTarget) },
							[ busyOp === 'inspect' && busyId === s.id ? _('Checking…') :
								busyOp === 'restore' && busyId === s.id ? _('Restoring…') : _('Restore') ]),
						E('button', { type: 'button', class: 'u-link', 'data-snap-action': 'download',
							'data-snapshot-id': s.id, disabled: busy ? '' : null,
							click: () => this.downloadSnapshot(s.id) },
							[ busyOp === 'download' && busyId === s.id ? _('Downloading…') : _('Download') ]),
						E('button', { type: 'button', class: 'u-link u-bad', 'data-snap-action': 'delete',
							'data-snapshot-id': s.id, disabled: busy ? '' : null,
							click: (ev) => this.confirmDeleteSnapshot(s, ev.currentTarget) },
							[ busyOp === 'delete' && busyId === s.id ? _('Deleting…') : _('Delete') ])
					]));
				}
				return E('li', { class: 'u-snap-row', 'data-snapshot-id': s.id }, rowNodes);
			})));
		}

		this.snapBody.replaceChildren(...nodes);
	},

	finishSnapshot(focusNote = false) {
		const { busy, busyId } = this.snap;
		this.snap.busy = this.snap.busyId = null;
		this.drawSnapshots();
		if (document.activeElement !== document.body) return;
		const target = focusNote ? this.snapBody.querySelector('input') :
			Array.from(this.snapBody.querySelectorAll(`[data-snap-action="${busy}"]`))
				.find(button => !busyId || button.dataset.snapshotId === busyId);
		(target || this.snapBody.querySelector('[data-snap-action="create"]'))?.focus();
	},

	async createSnapshot() {
		if (this.managementWritable === false || !this.snap?.available || this.snap.busy) return;
		if (typeof callBackupCreate !== 'function') return;
		const focusNote = document.activeElement === this.snapBody.querySelector('input');
		this.snap.busy = 'create';
		this.snap.busyId = null;
		this.snap.error = null;
		this.snap.status = null;
		this.drawSnapshots();
		try {
			const res = await callBackupCreate(this.snap.note || '');
			if (!res || res.ok !== true) {
				this.snap.error = this.snapError(res?.error);
			} else {
				this.snap.note = '';
				this.snap.status = _('Snapshot saved.');
				if (!(await this.loadSnapshots(true)) && res.snapshot && typeof res.snapshot === 'object') {
					this.snap.list = [ res.snapshot, ...this.snap.list.filter((x) => x.id !== res.snapshot.id) ].slice(0, this.snap.max || 5);
				}
			}
		} catch {
			this.snap.error = _('Could not save the snapshot. Check the router connection and try again.');
		} finally {
			this.finishSnapshot(focusNote);
		}
	},

	async downloadSnapshot(id) {
		if (this.managementWritable === false || !this.snap?.available || this.snap.busy) return;
		if (typeof callBackupDownload !== 'function') return;
		this.snap.busy = 'download';
		this.snap.busyId = id;
		this.snap.error = null;
		this.snap.status = null;
		this.drawSnapshots();
		try {
			const res = await callBackupDownload(id);
			if (!res || res.ok !== true || typeof res.data_b64 !== 'string') {
				this.snap.error = this.snapError(res?.error);
			} else {
				const bin = atob(res.data_b64);
				const bytes = new Uint8Array(bin.length);
				for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
				this.saveArchive(new Blob([ bytes ], { type: 'application/gzip' }), cleanText(res.filename) || `backup-${id}.tar.gz`);
			}
		} catch {
			this.snap.error = _('Could not download the snapshot.');
		} finally {
			this.finishSnapshot();
		}
	},

	confirmDeleteSnapshot(s, opener) {
		if (this.managementWritable === false || !this.snap?.available || this.snap.busy) return;
		const dateLabel = this.snapDate(s.created, s.id);
		const note = cleanText(s.note);
		const close = () => { ui.hideModal(); opener?.focus?.(); };
		const cancel = E('button', { type: 'button', class: 'btn', click: close }, [ _('Cancel') ]);
		ui.showModal(_('Delete snapshot?'), [
			E('p', {}, [ note
				? _('Delete the snapshot "%s" from %s? This cannot be undone.').format(note, dateLabel)
				: _('Delete the snapshot from %s? This cannot be undone.').format(dateLabel) ]),
			E('div', { class: 'button-row' }, [
				cancel,
				E('button', { type: 'button', class: 'btn cbi-button-negative important', click: async (ev) => {
					ev.currentTarget.disabled = cancel.disabled = true;
					ui.hideModal();
					await this.deleteSnapshot(s.id);
				} }, [ _('Delete') ])
			])
		]);
	},

	async confirmRestoreSnapshot(s, opener) {
		if (this.managementWritable === false || !this.snap?.available || this.snap.busy) return;
		if (typeof callBackupInspect !== 'function' || typeof callBackupRestore !== 'function') return;
		this.snap.busy = 'inspect';
		this.snap.busyId = s.id;
		this.snap.error = null;
		this.snap.status = null;
		this.drawSnapshots();
		let res = null;
		try { res = await callBackupInspect(s.id); } catch { res = null; }
		this.snap.busy = this.snap.busyId = null;
		if (!res || res.ok !== true || !res.snapshot || typeof res.snapshot !== 'object') {
			this.snap.error = res && res.error ? this.restoreError(res.error) :
				_('Could not check this snapshot. Check the router connection and try again.');
			this.drawSnapshots();
			return;
		}
		this.drawSnapshots();
		const snap = res.snapshot;
		const dateLabel = this.snapDate(snap.created, s.id);
		const note = cleanText(snap.note);
		const version = cleanText(snap.version) || _('Not recorded');
		const modelName = cleanText(snap.model_name) || cleanText(snap.model) || _('This router');
		const address = cleanText(snap.address);
		const files = (Array.isArray(snap.files) ? snap.files : [])
			.filter(f => typeof f === 'string' && !f.split('/').some(seg => seg.startsWith('._')));
		const prune = snap.prune && typeof snap.prune === 'object' ? snap.prune : null;
		const close = () => {
			ui.hideModal();
			const target = Array.from(this.snapBody.querySelectorAll('[data-snap-action="restore"]'))
				.find(button => button.dataset.snapshotId === s.id);
			(target || opener)?.focus?.();
		};
		const cancel = E('button', { type: 'button', class: 'btn', click: close }, [ _('Cancel') ]);
		const afterRestart = address
			? _('After the restart, open http://%s and sign in.').format(address)
			: _('After the restart, open the router\'s address (shown on the router label) and sign in.');
		ui.showModal(_('Restore snapshot?'), [
			E('p', {}, [ note
				? _('Restore the snapshot "%s" from %s?').format(note, dateLabel)
				: _('Restore the snapshot from %s?').format(dateLabel) ]),
			E('div', { class: 'u-sinfo warn' }, [
				data.icon('triangle-alert'),
				E('span', {}, [ _('Changes made after this snapshot will be lost. The router restarts. The sign-in password and router address may go back to the old ones.') ])
			]),
			E('div', { class: 'u-snap-review' }, [
				E('div', {}, [ E('span', { class: 'u-muted' }, [ _('Router model: ') ]), modelName ]),
				E('div', {}, [ E('span', { class: 'u-muted' }, [ _('Software version: ') ]), version ]),
				E('div', {}, [ E('span', { class: 'u-muted' }, [ _('Address after restart: ') ]), address ? 'http://' + address : _('The router\'s address (shown on the router label)') ])
			]),
			E('p', {}, [ afterRestart ]),
			E('details', { class: 'u-snap-files' }, [
				E('summary', {}, [ _('Show the %d files that will be replaced').format(files.length) ]),
				files.length
					? E('ul', {}, files.map((f) => E('li', {}, [ '/' + f ])))
					: E('p', { class: 'u-muted' }, [ _('No files listed.') ])
			]),
			E('p', { class: 'u-muted' }, [ _('A snapshot of the current settings is saved first.') ]),
			prune ? E('p', { class: 'u-muted' }, [ _('The oldest other snapshot from %s will be removed to make room.').format(this.snapDate(prune.created, prune.id)) ]) : null,
			E('div', { class: 'button-row' }, [
				cancel,
				E('button', { type: 'button', class: 'btn cbi-button-negative important', click: async (ev) => {
					ev.currentTarget.disabled = cancel.disabled = true;
					ui.hideModal();
					await this.restoreSnapshot(s.id, address);
				} }, [ _('Restore and restart') ])
			])
		]);
	},

	async pollRestoreJob(token) {
		const deadline = Date.now() + 10 * 60 * 1000;
		let failures = 0;
		let hadFailure = false;
		let seen = false;
		let lastPhase = null;
		for (;;) {
			let listed;
			try {
				listed = await callBackupList();
				failures = 0;
			}
			catch {
				hadFailure = true;
				if (failures < 60) {
					failures++;
					await new Promise((resolve) => setTimeout(resolve, this.jobPollMs ?? 1000));
					continue;
				}
				return { lost: true };
			}
			const job = listed?.restore;
			if (job && job.token === token) {
				seen = true;
				if (typeof job.phase === 'string') lastPhase = job.phase;
				if (job.done === true) return job;
			} else if (job && job.token !== token) {
				return { ok: false, error: 'busy' };
			} else if (hadFailure || seen) {
				if (lastPhase === 'rebooting') return { ok: true, rebooted: true };
				return { lost: true };
			}
			if (Date.now() >= deadline) return { ok: false, error: 'timeout' };
			await new Promise((resolve) => setTimeout(resolve, this.jobPollMs ?? 1000));
		}
	},

	async resumeRestoreJob(job) {
		if (!job || typeof job !== 'object') return;
		if (job.done === true) {
			if (!this.snap.error && !this.snap.status) {
				this.showRestoreResult(job, null);
				this.drawSnapshots();
			}
			return;
		}
		if (!job.token || this.snap.busy) return;
		this.snap.busy = 'restore';
		this.snap.busyId = job.id || null;
		this.snap.error = null;
		this.snap.status = null;
		this.drawSnapshots();
		try {
			const res = await this.pollRestoreJob(job.token);
			if (res?.lost) {
				this.snap.error = _('Lost connection to the router. It may be restarting with the restored settings. Wait a minute, then open the router\'s address and sign in.');
			} else {
				this.showRestoreResult(res, null);
			}
		} catch {
			this.snap.error = _('Lost connection to the router. It may be restarting with the restored settings. Wait a minute, then open the router\'s address and sign in.');
		} finally {
			await this.loadSnapshots(true);
			this.finishSnapshot();
		}
	},

	showRestoreResult(res, address) {
		if (res && res.ok === true) {
			if (res.rebooted === true) {
				this.snap.status = address
					? _('Settings restored. The router has restarted. Open http://%s and sign in.').format(address)
					: _('Settings restored. The router has restarted. Open the router\'s address and sign in.');
				return;
			}
			this.snap.status = address
				? _('Settings restored. The router is restarting. Open http://%s in a minute and sign in.').format(address)
				: _('Settings restored. The router is restarting. Open the router\'s address in a minute and sign in.');
			return;
		}
		const backup = cleanText(res?.backup_id) || _('made just before');
		if (res?.error === 'marker_failed' && res.restored === true) {
			this.snap.error = _('The new settings were written, but the recovery marker could not be cleared. Restarting may put back snapshot %s.').format(backup);
			return;
		}
		if ((res?.error === 'reboot_failed' || res?.error === 'recovery_unavailable') && res.restored === true) {
			this.snap.error = _('Settings restored, but the router could not restart automatically. Restart it manually.');
			return;
		}
		if (res?.error === 'restore_failed' || res?.error === 'job_stopped') {
			if (res.changed === false) {
				this.snap.error = _('The restore stopped before changing any settings. Nothing was changed.');
				return;
			}
			if (res.rolled_back === true) {
				this.snap.error = _('The restore did not finish. The previous settings were put back.');
				return;
			}
			if (res.error === 'restore_failed' && res.rolled_back === false) {
				this.snap.error = _('The restore did not finish and the previous settings could not be put back automatically. Restore snapshot %s from the LuCI flash page or with sysupgrade.').format(backup);
				return;
			}
			this.snap.error = _('The restore stopped before it finished. The previous settings may not have been put back automatically. Restore snapshot %s from the LuCI flash page or with sysupgrade.').format(backup);
			return;
		}
		if (res?.error === 'timeout') {
			this.snap.error = _('The restore is still running. Reload this page to check the result.');
			return;
		}
		this.snap.error = this.restoreError(res?.error);
	},

	async restoreSnapshot(id, address) {
		if (this.managementWritable === false || !this.snap?.available || this.snap.busy) return;
		if (typeof callBackupRestore !== 'function') return;
		this.snap.busy = 'restore';
		this.snap.busyId = id;
		this.snap.error = null;
		this.snap.status = null;
		this.drawSnapshots();
		let refresh = false;
		try {
			let res = await callBackupRestore(id);
			if (res && res.ok === true && res.started === true && res.job?.token)
				res = await this.pollRestoreJob(res.job.token);
			if (res?.lost) {
				this.snap.error = address
					? _('Lost connection to the router. It may be restarting with the restored settings. Wait a minute, then open http://%s and sign in.').format(address)
					: _('Lost connection to the router. It may be restarting with the restored settings. Wait a minute, then open the router\'s address and sign in.');
			} else {
				refresh = res?.ok !== true;
				this.showRestoreResult(res, address);
			}
		} catch {
			this.snap.error = address
				? _('Lost connection to the router. It may be restarting with the restored settings. Wait a minute, then open http://%s and sign in.').format(address)
				: _('Lost connection to the router. It may be restarting with the restored settings. Wait a minute, then open the router\'s address and sign in.');
		} finally {
			if (refresh) await this.loadSnapshots(true);
			this.finishSnapshot();
		}
	},

	async deleteSnapshot(id) {
		if (this.managementWritable === false || !this.snap?.available || this.snap.busy) return;
		if (typeof callBackupDelete !== 'function') return;
		this.snap.busy = 'delete';
		this.snap.busyId = id;
		this.snap.error = null;
		this.snap.status = null;
		this.drawSnapshots();
		try {
			const res = await callBackupDelete(id);
			if (!res || res.ok !== true) {
				this.snap.error = this.snapError(res?.error);
			} else {
				this.snap.status = _('Snapshot deleted.');
				if (!(await this.loadSnapshots(true))) {
					this.snap.list = this.snap.list.filter((x) => x.id !== id);
				}
			}
		} catch {
			this.snap.error = _('Could not delete the snapshot. Check the router connection and try again.');
		} finally {
			this.finishSnapshot();
		}
	},

	passwordWarning() {
		return E('div', { 'class': 'u-sinfo warn' }, [
			data.icon('triangle-alert'),
			E('span', {}, [ _('No administrator password is set. Anyone on your network can sign in and change this router.') ])
		]);
	},

	password() {
		if (this.managementWritable === false) {
			this.clearPassword = () => {};
			return E('p', { class: 'u-muted' }, [ _('Changing the password requires administrator write access.') ]);
		}
		const mask = () => pf.node.querySelectorAll('[aria-pressed="true"]').forEach(b => b.click());
		const status = E('div', { 'role': 'status' });
		const button = E('button', { 'type': 'submit', 'class': 'btn cbi-button-positive' },
			[ this.warning ? _('Set Password') : _('Change Password') ]);
		const pf = new set.Form(() => {
			status.textContent = '';
			if (pf.node.querySelector('.u-invalid')) validate();
		});
		pf.input('pw', _('New Password'), '', { password: true, trim: false,
			help: _('At least %d characters.').format(set.ADMIN_PW_MIN), validate: set.vAdminPw });
		pf.input('pw2', _('Confirm Password'), '', { password: true, trim: false,
			validate: (v, a) => v == a.pw ? null : _('The passwords do not match.') });

		const validate = () => {
			const valid = pf.validate();
			for (const field of pf.rows)
				field.ctl.querySelector('input').setAttribute('aria-invalid', String(!!field.err.textContent));
			return valid;
		};
		for (const field of pf.rows) {
			field.err.id = 'u-error-' + field.key;
			const hint = field.row.querySelector('.u-fhelp');
			if (hint) hint.id = 'u-hint-' + field.key;
			field.ctl.querySelector('input').setAttribute('aria-describedby', hint ? hint.id + ' ' + field.err.id : field.err.id);
		}

		this.clearPassword = () => {
			form.reset();
			mask();
			for (const field of pf.rows) {
				field.err.textContent = '';
				field.row.classList.remove('u-invalid');
				field.ctl.querySelector('input').removeAttribute('aria-invalid');
			}
			status.textContent = '';
		};

		const submit = async (ev) => {
			ev.preventDefault();
			if (button.disabled) return;
			status.textContent = '';
			if (!validate()) {
				pf.node.querySelector('.u-invalid input').focus();
				return;
			}

			mask();
			this.pwToggle.disabled = true;
			for (const control of form.elements) control.disabled = true;
			button.textContent = _('Setting password…');
			const ok = await L.resolveDefault(set.setPassword('root', pf.values().pw), false);
			for (const control of form.elements) control.disabled = false;
			this.pwToggle.disabled = false;
			button.textContent = this.warning && !ok ? _('Set Password') : _('Change Password');
			status.className = ok ? 'u-ok' : 'u-bad';
			if (!ok) {
				status.textContent = _('The password could not be set. Try again.');
				return;
			}

			this.clearPassword();
			status.textContent = this.warning ? _('Password set. Use it the next time you sign in.') :
				_('Password changed. Use it the next time you sign in.');
			if (this.warning) {
				this.warning.remove();
				this.warning = null;
				document.getElementById('u-nopw')?.remove();
				document.querySelector('#u-header .u-setpw')?.remove();
				if (form.hidden) this.showPassword(false);
			}
		};

		const form = E('form', { id: 'u-admin-password', class: 'u-mgmt-pw u-setup-editor', method: 'post', submit }, [
			E('p', { class: 'u-muted' }, [ _('The new password takes effect immediately for web and SSH sign-in as root.') ]),
			pf.node, button, status
		]);
		return form;
	},

	preferences() {
		const mode = document.documentElement.getAttribute('data-cx-mode') || 'auto';
		const af = new set.Form(() => {
			const v = af.values();

			window.cortexSetMode?.(v.mode);
			if (!ispField || v.ispOn === this.isp.enabled) return;
			const input = ispField.ctl.querySelector('input');
			if (input.disabled) return;
			input.disabled = true;
			ispField.err.textContent = '';
			callIspSet(!!v.ispOn).then((r) => {
				if (r.enabled !== v.ispOn) throw new Error(_('Could not save ISP lookup preference.'));
				this.isp.enabled = r.enabled;
			}).catch(() => {
				input.checked = !!this.isp.enabled;
				ispField.err.textContent = _('Could not save ISP lookup preference.');
			}).finally(() => { input.disabled = false; });
		});

		af.chips('mode', _('Theme'), mode, [ [ 'light', _('Light') ], [ 'dark', _('Dark') ], [ 'auto', _('System') ] ],
			{ helpPopover: true, help: _('Saved in this browser.') });
		const ispField = this.isp && this.managementWritable !== false && af.check('ispOn', _('ISP lookup'), this.isp.enabled, _('Show Internet provider'), {
			toggle: true, help: _('The router contacts speed.cloudflare.com daily and when your Internet connection changes to identify your provider.')
		});
		if (ispField) ispField.err.setAttribute('role', 'alert');

		return af.node;
	},

	controls() {
		const leds = uci.sections('system', 'led').length;
		const reboot = (ev) => {
			const opener = ev.currentTarget;
			const close = () => { ui.hideModal(); opener.focus(); };
			const cancel = E('button', { 'type': 'button', 'class': 'btn', 'click': close }, [ _('Cancel') ]);

			ui.showModal(_('Restart the router?'), [
				E('p', {}, [ _('The router restarts now. Every device loses its connection for about two minutes.') ]),
				E('div', { 'class': 'button-row' }, [ cancel,
					E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': async (event) => {
						event.currentTarget.disabled = cancel.disabled = true;
						try {
							const code = await set.reboot();
							if (code != 0) throw new Error(_('The reboot command failed with code %d').format(code));
							ui.showModal(_('Rebooting…'), [ E('p', { 'class': 'spinning' }, [ _('Waiting for the router to come back…') ]) ]);
							window.setTimeout(() => ui.awaitReconnect(), 15000);
						}
						catch (e) {
							close();
							ui.addNotification(null, E('p', {}, [ e.message ]));
						}
					} }, [ _('Restart') ])
				])
			]);
			requestAnimationFrame(() => requestAnimationFrame(() => {
				if (cancel.isConnected && document.body.classList.contains('modal-overlay-active'))
					cancel.focus();
			}));
		};

		const link = (label, path) => E('a', { class: 'u-link', href: L.url(path) }, [ label, data.icon('chevron-right') ]);
		const rows = [];
		if (this.onboardingWritable !== false) rows.push(link(_('Guided setup'), 'admin/settings/onboarding'));
		rows.push(link(leds ? _('LEDs: %d configured').format(leds) : _('LED configuration'), 'admin/system/leds'),
			link(_('Scheduled tasks'), 'admin/system/crontab'),
			link(_('All system settings (LuCI)'), 'admin/system/system'));
		if (this.managementWritable !== false)
			rows.push(E('div', { class: 'u-mgmt-restart' }, [
				E('button', { type: 'button', class: 'btn u-danger', click: reboot }, [ data.icon('power'), _('Restart') ])
			]));
		const box = set.box(_('Maintenance'), null, rows);
		box.dataset.sec = 'controls';
		return box;
	},


	canChangeMode() {
		return this.managementWritable !== false && this.onboardingWritable !== false;
	},

	networkSetup() {
		this.modeBody = E('div');
		const box = set.box(_('Network setup'), null, [ this.modeBody ]);
		box.dataset.sec = 'network';
		this.drawNetwork();
		return box;
	},

	modeAlert(title, lines) {
		const list = (lines || []).filter(Boolean);
		return E('div', { class: 'u-sinfo warn', role: 'alert', tabindex: '-1' }, [
			data.icon('triangle-alert'),
			E('div', {}, [
				title ? E('strong', { style: 'display:block' }, [ title ]) : '',
				list.length ? E('ul', { style: 'margin:4px 0 0;padding-left:18px' }, list.map((line) => E('li', {}, [ line ]))) : ''
			])
		]);
	},

	modeNotice(text, role) {
		return E('div', { class: 'u-sinfo', role: role || null, tabindex: role ? '-1' : null }, [ E('span', {}, [ text ]) ]);
	},

	modeWarn(text) {
		return E('div', { class: 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [ text ]) ]);
	},

	modeItem(item) {
		const state = { install: _('Will be installed'), remove: _('Will be removed'), keep: _('Kept') }[item.action];
		const tone = item.action === 'install' ? 'info' : item.action === 'remove' ? 'warn' : 'off';
		return E('div', { class: 'u-wiz-rrow' }, [
			E('div', { class: 'u-wiz-rhead' }, [
				E('strong', {}, [ item.name ]),
				E('span', { class: `u-chip ${tone}` }, [ state ])
			]),
			item.reason ? E('div', { class: 'u-wiz-facts' }, [ E('span', {}, [ item.reason ]) ]) : ''
		]);
	},

	pkgName(id) {
		const p = Array.isArray(this.inv?.packages) ? this.inv.packages.find((x) => x && x.id === id) : null;
		return cleanText(p?.name) || id;
	},

	modeItems(review, action, ids) {
		let items = review.items.filter((item) => item.action === action);
		if (!items.length && ids.length)
			items = ids.map((id) => ({ id, name: this.pkgName(id), action, reason: '' }));
		return items;
	},

	drawNetwork() {
		if (!this.modeBody) return;
		const nodes = [];
		const ready = !!this.inv && !!this.currentMode;
		const writable = this.canChangeMode();

		if (this.modeResult) {
			const res = this.modeResult;
			if (res.ok) {
				nodes.push(this.modeNotice(res.message, 'status'));
				(res.warnings || []).forEach((w) => nodes.push(this.modeWarn(w)));
			} else {
				const lines = [ res.reason ];
				if (res.completed && res.completed.length)
					lines.push(_('Completed: %s.').format(res.completed.join(', ')));
				lines.push(...(res.blockers || []), ...(res.warnings || []), ...(res.note ? [ res.note ] : []));
				nodes.push(this.modeAlert(_('Mode change did not finish'), lines));
			}
		}

		if (this.modeInvError || !ready) {
			nodes.push(this.modeAlert(_('Installed mode could not be checked'), [
				_('Reload the page or try again before changing the network setup.')
			]));
			nodes.push(E('div', { class: 'u-mgmt-actions' }, [
				E('button', { type: 'button', class: 'btn', disabled: this.modeApplying || this.modeReviewLoading ? '' : null,
					click: () => this.retryModeInventory() }, [ _('Try again') ])
			]));
			this.modeBody.replaceChildren(...nodes);
			this.restoreModeFocus();
			return;
		}

		nodes.push(E('div', { class: 'u-mgmt-line' }, [
			E('span', {}, [ _('Current mode') ]),
			E('strong', {}, [ MODE_LABEL[this.currentMode] ])
		]));
		nodes.push(E('p', { class: 'u-muted' }, [
			_('Mode changes install or remove panel packages. They do not change your Wi-Fi, network or firewall settings.')
		]));

		if (!writable) {
			nodes.push(E('p', { class: 'u-muted' }, [ _('Changing the mode requires administrator write access.') ]));
			this.modeBody.replaceChildren(...nodes);
			this.restoreModeFocus();
			return;
		}

		const choices = [ 'router', 'single', 'multiap' ].map((value) => {
			const input = E('input', { type: 'radio', name: 'mgmt-mode', value: value,
				checked: this.modeTarget === value ? '' : null, disabled: this.modeApplying || this.modeReviewLoading ? '' : null,
				change: () => {
					if (this.modeApplying || this.modeReviewLoading || this.modeTarget === value) return;
					this.modeTarget = value;
					this.modeReview = null;
					this.modeReviewError = null;
					this.modeResult = null;
					this.modeSeq++;
					this.modeFocus = 'radio';
					this.drawNetwork();
				} });
			return E('label', { class: 'u-card' }, [ input,
				E('span', { class: 'u-card-txt' }, [
					E('strong', {}, [ MODE_LABEL[value] ]),
					E('span', {}, [ MODE_DESC[value] ])
				]),
				E('span', { class: 'u-card-tick' }, [ data.icon('check') ])
			]);
		});
		nodes.push(E('div', { class: 'u-cards', role: 'radiogroup', 'aria-label': _('Network setup mode'),
			style: 'grid-template-columns:repeat(auto-fit,minmax(160px,1fr))' }, choices));

		const same = this.modeTarget === this.currentMode;
		const loading = this.modeReviewLoading;
		nodes.push(E('div', { class: 'u-mgmt-actions' }, [
			E('button', { type: 'button', class: 'btn', 'data-mode-action': 'review',
				disabled: same || this.modeApplying || loading ? '' : null,
				click: () => this.reviewMode() }, [ loading ? _('Checking…') : _('Review changes') ]),
			same ? E('span', { class: 'u-muted' }, [ _('This is the current mode.') ]) : ''
		]));

		if (loading) nodes.push(E('p', { class: 'u-muted', role: 'status' }, [ _('Checking what will change…') ]));
		if (this.modeReviewError) nodes.push(this.modeAlert(null, [ this.modeReviewError ]));

		if (this.modeReview && !loading) {
			const r = this.modeReview;
			const target = r.target || this.modeTarget;
			const targetLabel = MODE_LABEL[target] || target;
			const installs = this.modeItems(r, 'install', r.install_ids);
			const removals = this.modeItems(r, 'remove', r.remove_ids);
			const keeps = this.modeItems(r, 'keep', []);
			const reviewNodes = [];
			reviewNodes.push(E('div', { class: 'u-fhead', 'data-mode-review-heading': '', tabindex: '-1' },
				[ _('Review change to %s').format(targetLabel) ]));
			if (installs.length) {
				reviewNodes.push(E('div', { class: 'u-fhead' }, [ _('Adds functionality') ]));
				installs.forEach((item) => reviewNodes.push(this.modeItem(item)));
			}
			if (removals.length) {
				reviewNodes.push(E('div', { class: 'u-fhead' }, [ _('Removes functionality') ]));
				removals.forEach((item) => reviewNodes.push(this.modeItem(item)));
				reviewNodes.push(E('p', { class: 'u-muted' }, [
					_('Your Wi-Fi, network and firewall settings are kept. Access points keep their last applied networks and are not reset.')
				]));
			}
			if (keeps.length) {
				reviewNodes.push(E('div', { class: 'u-fhead' }, [ _('Kept') ]));
				keeps.forEach((item) => reviewNodes.push(this.modeItem(item)));
			}
			if (!installs.length && !removals.length && !keeps.length)
				reviewNodes.push(E('p', { class: 'u-muted' }, [ _('No package changes are needed for this choice.') ]));

			if (r.blockers.length) {
				const lines = r.blockers.slice();
				if (r.reason && !lines.includes(r.reason)) lines.push(r.reason);
				reviewNodes.push(this.modeAlert(_('This change is blocked'), lines));
			} else if (!r.can_apply) {
				reviewNodes.push(this.modeAlert(null, [ r.reason || _('This change is not available on this router right now.') ]));
			} else if (r.reason) {
				reviewNodes.push(E('p', { class: 'u-muted' }, [ r.reason ]));
			}
			r.warnings.forEach((w) => reviewNodes.push(this.modeWarn(w)));

			const hasInstall = installs.length > 0 || r.install_ids.length > 0;
			const hasRemove = removals.length > 0 || r.remove_ids.length > 0;
			const confirmLabel = hasRemove && !hasInstall ? _('Remove packages and change to %s').format(targetLabel)
				: hasInstall && !hasRemove ? _('Install packages and change to %s').format(targetLabel)
				: _('Apply changes and change to %s').format(targetLabel);
			const actions = [
				E('button', { type: 'button', class: 'btn cbi-button-positive', 'data-mode-action': 'confirm',
					disabled: !r.can_apply || this.modeApplying ? '' : null, click: () => this.applyMode() },
					[ this.modeApplying ? _('Changing mode…') : confirmLabel ]),
				E('button', { type: 'button', class: 'btn', disabled: this.modeApplying ? '' : null,
					click: () => this.cancelReview() }, [ _('Cancel') ])
			];
			reviewNodes.push(E('div', { class: 'u-mgmt-actions button-row' }, actions));
			if (this.modeApplying) reviewNodes.push(E('p', { class: 'u-muted', role: 'status' }, [ this.modeJob?.text || _('Changing mode…') ]));
			nodes.push(E('div', { 'data-mode-review': '' }, reviewNodes));
		}

		this.modeBody.replaceChildren(...nodes);
		this.restoreModeFocus();
	},

	restoreModeFocus() {
		const kind = this.modeFocus;
		if (!kind || !this.modeBody) return;
		this.modeFocus = null;
		const attempt = () => {
			if (!this.modeBody || !this.modeBody.isConnected) return false;
			let target = null;
			if (kind === 'radio') target = this.modeBody.querySelector(`input[name="mgmt-mode"][value="${this.modeTarget}"]`);
			else if (kind === 'review') target = this.modeBody.querySelector('[data-mode-review-heading]');
			else if (kind === 'alert') target = this.modeBody.querySelector('[role="alert"]');
			else if (kind === 'status') target = this.modeBody.querySelector('[role="status"]');
			else if (kind === 'reviewButton') {
				target = this.modeBody.querySelector('[data-mode-action="review"]');
				if (target && target.disabled) target = this.modeBody.querySelector('input[name="mgmt-mode"]:checked');
			}
			if (!target || target.disabled) return false;
			if (target.tagName !== 'BUTTON' && target.tagName !== 'INPUT' && !target.hasAttribute('tabindex'))
				target.setAttribute('tabindex', '-1');
			target.focus();
			return true;
		};
		if (attempt()) return;
		requestAnimationFrame(() => { if (!attempt()) requestAnimationFrame(attempt); });
	},

	async refreshModeInventory() {
		let inv = null;
		if (typeof callModeInventory === 'function') {
			try { inv = await callModeInventory(); } catch (e) { inv = null; }
		}
		if (inv && typeof inv === 'object') {
			this.inv = inv;
			this.currentMode = uiMode(inv.mode);
			if (this.currentMode) {
				this.modeInvError = false;
				this.modeTarget = this.currentMode;
				return true;
			}
		}
		this.inv = null;
		this.currentMode = null;
		this.modeInvError = true;
		return false;
	},

	async pollJob(id, onProgress) {
		if (typeof callJobStatus !== 'function')
			return { ok: false, error: 'unavailable', reason: _('The router cannot report progress for this change.') };
		const deadline = Date.now() + (this.jobTimeoutMs ?? 120000);
		let pollFailures = 0;
		for (;;) {
			let raw;
			try {
				raw = await callJobStatus(id);
				pollFailures = 0;
			}
			catch {
				if (pollFailures < 2) {
					pollFailures++;
					await new Promise((resolve) => setTimeout(resolve, this.jobPollMs ?? 1000));
					continue;
				}
				return { ok: false, error: 'status', reason: _('Could not check the progress of this change. Check the router connection.') };
			}
			if (raw && typeof raw === 'object' && raw.ok === false && !raw.job && raw.done !== true) {
				return { ok: false, error: cleanText(raw.error) || 'status',
					reason: cleanText(raw.reason) || _('The router could not report the result of this change.') };
			}
			const job = jobObject(raw);
			if (!job) return { ok: false, error: 'status', reason: _('Could not read the progress of this change.') };
			if (jobDone(job)) {
				if (job.ok === true) return Object.assign({ ok: true }, job);
				const blockers = textList(job.blockers);
				return Object.assign({ ok: false }, job, {
					reason: cleanText(job.reason) || cleanText(raw?.reason) || blockers[0] || _('The change did not finish.')
				});
			}
			if (onProgress) onProgress(job);
			if (Date.now() >= deadline)
				return { ok: false, error: 'timeout', reason: _('The change is still running. Reload this page to check the result.') };
			await new Promise((resolve) => setTimeout(resolve, this.jobPollMs ?? 1000));
		}
	},

	async refreshRoutes() {
		try { if (ui && ui.menu && typeof ui.menu.flushCache === 'function') ui.menu.flushCache(); } catch (e) {}
		const [ wifi, onboarding, management ] = await Promise.all([
			routeWritable([ 'admin', 'wifi' ]),
			routeWritable([ 'admin', 'settings', 'onboarding' ]),
			routeWritable([ 'admin', 'settings', 'management' ])
		]);
		this.wifiWritable = wifi !== false;
		this.onboardingWritable = onboarding !== false;
		this.managementWritable = management !== false;
		const issues = [];
		const verify = async (id, label) => {
			const pkg = Array.isArray(this.inv?.packages) ? this.inv.packages.find((x) => x && x.id === id) : null;
			const route = cleanText(pkg?.route);
			if (!pkg || !pkg.installed || !route) return;
			const path = route.split('#')[0].split('/').filter(Boolean);
			if (!(await routeWritable(path)))
				issues.push(_('%s settings are not available for this session after the change.').format(label));
		};
		await verify('wifi', MODE_LABEL.single);
		await verify('multiap', MODE_LABEL.multiap);
		return issues;
	},

	async retryModeInventory() {
		if (this.modeApplying || this.modeReviewLoading) return;
		this.modeSeq++;
		this.modeReview = null;
		this.modeReviewError = null;
		const ok = await this.refreshModeInventory();
		this.modeFocus = ok ? 'reviewButton' : 'alert';
		this.drawNetwork();
	},

	async reviewMode() {
		if (!this.canChangeMode() || this.modeApplying || this.modeReviewLoading) return;
		if (this.modeTarget === this.currentMode) return;
		const target = this.modeTarget;
		const seq = ++this.modeSeq;
		this.modeReviewLoading = true;
		this.modeReview = null;
		this.modeReviewError = null;
		this.modeResult = null;
		this.modeFocus = null;
		this.drawNetwork();
		let raw = null;
		const missing = typeof callModeReview !== 'function';
		let failed = false;
		if (!missing) {
			try { raw = await callModeReview(target); } catch (e) { failed = true; }
		}
		if (seq !== this.modeSeq) return;
		this.modeReviewLoading = false;
		if (missing || failed || !raw || typeof raw !== 'object') {
			this.modeReview = null;
			this.modeReviewError = missing ? _('Mode changes are not available on this router.')
				: failed ? _('Could not check what will change. Check the router connection and try again.')
				: _('Could not check what will change. Try again.');
			this.modeFocus = 'alert';
			this.drawNetwork();
			return;
		}
		this.modeReview = normalizeModeReview(raw, target);
		this.modeFocus = this.modeReview.can_apply ? 'review' : 'alert';
		this.drawNetwork();
	},

	cancelReview() {
		if (this.modeApplying) return;
		this.modeSeq++;
		this.modeReview = null;
		this.modeReviewError = null;
		this.modeResult = null;
		this.modeFocus = 'reviewButton';
		this.drawNetwork();
	},

	async applyMode() {
		if (!this.canChangeMode() || this.modeApplying || !this.modeReview || !this.modeReview.can_apply) return;
		const target = this.modeReview.target || this.modeTarget;
		const seq = ++this.modeSeq;
		this.modeApplying = true;
		this.modeJob = null;
		this.modeResult = null;
		this.modeReviewError = null;
		this.modeFocus = null;
		this.drawNetwork();
		let raw = null;
		const missing = typeof callModeApply !== 'function';
		let transportError = false;
		if (!missing) {
			try {
				raw = await callModeApply(target, true);
				if (seq === this.modeSeq && isAcceptedJob(raw)) {
					this.modeJob = { text: jobProgress(raw.job) };
					this.drawNetwork();
					raw = await this.pollJob(cleanText(raw.job.id), (job) => {
						if (seq !== this.modeSeq) return;
						this.modeJob = { text: jobProgress(job) };
						this.drawNetwork();
					});
				}
			} catch (e) { transportError = true; }
		}
		if (seq !== this.modeSeq) return;
		const completed = completedModeSteps(raw);
		const applied = raw && typeof raw === 'object'
			? (Array.isArray(raw.applied) ? raw.applied.length > 0 : !!raw.applied) : false;
		const partial = completed.length > 0 || applied;
		let invOk = !!this.inv && !!this.currentMode;
		if (!missing) invOk = await this.refreshModeInventory();
		if (seq !== this.modeSeq) return;
		let routeIssues = [];
		if (!missing && (raw?.ok === true || partial))
			routeIssues = await this.refreshRoutes();
		if (seq !== this.modeSeq) return;
		this.modeApplying = false;
		this.modeJob = null;
		this.modeReview = null;
		const warnings = raw && typeof raw === 'object' ? textList(raw.warnings).concat(routeIssues) : routeIssues;
		if (!missing && !transportError && raw && raw.ok === true) {
			const reported = uiMode(raw.mode) || target;
			if (invOk && this.currentMode && this.currentMode !== target) {
				this.modeResult = { ok: false, partial: true, warnings: warnings,
					reason: _('The router reported a change, but the installed mode is still %s.').format(MODE_LABEL[this.currentMode]),
					blockers: [], completed: completed.map((c) => c.action === 'remove'
						? _('%s removed').format(this.pkgName(c.id)) : _('%s installed').format(this.pkgName(c.id))),
					note: _('The current mode below reflects what is installed now.') };
				this.modeFocus = 'alert';
			} else {
				this.modeResult = { ok: true, warnings: warnings,
					message: invOk
						? _('Mode changed to %s.').format(MODE_LABEL[this.currentMode || reported])
						: _('Mode changed to %s. Reload the page to check the installed mode.').format(MODE_LABEL[reported]) };
				this.modeFocus = 'status';
			}
		} else {
			const blockers = raw && typeof raw === 'object' ? textList(raw.blockers) : [];
			const reason = missing ? _('Mode changes are not available on this router.')
				: transportError ? _('Could not reach the router. Check the connection and try again.')
				: cleanText(raw?.reason) || blockers[0] || _('The mode change did not finish.');
			const rest = blockers.filter((b) => b !== reason);
			this.modeResult = { ok: false, partial: partial, reason: reason, blockers: rest, warnings: warnings,
				completed: completed.map((c) => c.action === 'remove'
					? _('%s removed').format(this.pkgName(c.id)) : _('%s installed').format(this.pkgName(c.id))),
				note: partial
					? (invOk ? _('Some packages may have changed. The current mode below reflects what is installed now.')
						: _('Some packages may have changed. Reload the page to check what is installed.'))
					: (invOk ? _('The current mode below reflects what is installed now.')
						: _('Reload the page to check what is installed.')) };
			this.modeFocus = 'alert';
		}
		this.drawNetwork();
	},

	/* Settings > Management > Updates. Separate from OpenWrt firmware. */
	updates() {
		this.updBody = E('div', { class: 'u-upd' });
		const sec = E('section', { 'data-sec': 'updates', id: 'updates' }, [
			E('div', { class: 'u-mgmt-line' }, [ E('h2', {}, [ _('Updates') ]) ]),
			this.updBody
		]);
		this.drawUpdates();
		return sec;
	},

	updError(code) {
		const text = {
			no_key: _('Updates need the release public key on this router.'),
			signature: _('The release signature could not be verified.'),
			invalid_metadata: _('The release metadata is invalid.'),
			unreachable: _('Could not reach the EasyWRT release site.'),
			too_large: _('The release metadata is too large.'),
			storage: _('Could not save the update state.'),
			no_current: _('The running version is not in the signed release list, so it cannot be put back automatically.'),
			current: _('The installed EasyWRT version could not be read.'),
			running: _('An update is already running.'),
			spawn: _('The update could not start.'),
			stopped: _('The update stopped before it finished.'),
			rollback_failed: _('The previous version could not be restored. The router needs attention before another update.'),
			interrupted: _('An update was interrupted. Restore the previous version before updating again.'),
			cleanup_pending: _('Temporary update files could not be removed. Retry cleanup to finish.'),
			split_update: _('This release cannot update the installed package set directly. Restore the previous version or use a compatible release.'),
			split_mismatch: _('The installed EasyWRT packages are from different versions. Restore a matching set before updating.'),
			split_preflight: _('This release does not include a compatible package set for the installed add-ons. Restore the previous version or wait for a compatible release.'),
			recovery: _('The previous version could not be restored. Check the router before trying again.')
		};
		return text[code] || _('The update failed.');
	},

	updAgo(ts) {
		if (!ts) return '';
		const d = Math.max(0, Math.round((Date.now() / 1000) - ts));
		if (d < 60) return _('just now');
		if (d < 3600) return _('%d minutes ago').format(Math.round(d / 60));
		if (d < 86400) return _('%d hours ago').format(Math.round(d / 3600));
		return _('%d days ago').format(Math.round(d / 86400));
	},

	updNotes(notes, more) {
		if (!Array.isArray(notes) || !notes.length) return '';
		const inline = (s) => String(s ?? '').replace(/\*\*([^*]+)\*\*/g, '$1');
		return E('div', { class: 'u-upd-notes' }, notes.map((r) => E('div', { class: 'u-upd-release' }, [
			E('h3', {}, [ r.version, r.title ? E('span', { class: 'u-muted' }, [ ' · ' + r.title ]) : '' ]),
			r.intro ? E('p', {}, [ inline(r.intro) ]) : '',
			...(r.sections || []).map((sec) => E('div', {}, [
				sec.h ? E('h4', {}, [ inline(sec.h) ]) : '',
				sec.p ? E('p', {}, [ inline(sec.p) ]) : '',
				sec.items?.length ? E('ul', {}, sec.items.map((item) => E('li', {}, [ inline(item) ]))) : ''
			])),
			r.more ? E('p', { class: 'u-muted' }, [ _('%d more changes').format(r.more) ]) : ''
		])).concat(more ? [ E('p', { class: 'u-muted' }, [ _('%d earlier releases in the changelog').format(more) ]) ] : []));
	},

	updSteps(job) {
		return E('ol', { class: 'u-upd-steps' }, (job.steps || []).map((s) => E('li', { class: `u-upd-step is-${s.status}` }, [
			E('span', { class: 'u-upd-dot', 'aria-hidden': 'true' }),
			E('div', {}, [
				E('strong', {}, [ s.text ]),
				s.detail ? E('span', {}, [ s.detail ]) : ''
			])
		])));
	},

	drawUpdates() {
		if (!this.updBody) return;
		const st = this.upd.status, job = st?.job || null;
		const running = !!(job && !job.done);
		const newer = !!(st && st.newer);
		const newerThanChannel = !!(st && !newer && cmpVersion(st.current, st.latest) === 1);
		const rows = [];

		rows.push(E('p', { class: 'u-muted' }, [ _('EasyWRT web interface. OpenWrt firmware is updated separately.') ]));
		if (!st) {
			rows.push(E('p', {}, [ _('Update status is unavailable.') ]));
			this.updBody.replaceChildren(...rows);
			return;
		}

		const recoveryCurrent = job && job.recovery
			? (job.rolled_back === true ? (st.current == job.from ? st.current : null)
				: job.rolled_back === false && job.unchanged !== true ? (st.current == job.to ? st.current : null)
				: (st.current == job.from || st.current == job.to ? st.current : null))
			: null;
		const doneOk = !!(job && job.done && job.ok && (job.recovery ? recoveryCurrent != null : st.current == job.to));
		const keptTarget = !!(doneOk && job.recovery && job.rolled_back !== true && st.current == job.to);
		const cleanupError = !!(job && job.done && !job.ok && [ 'cleanup_failed', 'recovery_cleanup' ].includes(job.error));
		const statusText = () => {
			if (running) {
				if (job.cleanup) return _('Finishing update cleanup…');
				return job.recovery ? _('Restoring %s…').format(job.from) : _('Updating to %s…').format(job.to);
			}
			if (st.why == 'cleanup_pending') {
				if (job && job.error == 'cleanup_failed') return _('Updated to %s; cleanup needed').format(st.current);
				if (job && job.rolled_back === true) return _('Restored %s; cleanup needed').format(st.current);
				if (job && job.unchanged === true) return _('%s is still running; cleanup needed').format(st.current);
				if (job && job.recovery && st.current == job.from) return _('%s is still running; cleanup needed').format(st.current);
				if (job && st.current == job.to) return _('Updated to %s; cleanup needed').format(st.current);
				return _('Update cleanup needed');
			}
			if (doneOk) {
				if (!job.recovery || keptTarget) return _('Updated to %s').format(st.current);
				if (job.unchanged === true && st.current == job.from) return _('%s is still running.').format(st.current);
				return _('Restored %s').format(st.current);
			}
			if (job && job.done && !job.ok && job.recovery) return _('Restoring %s did not finish').format(job.from);
			if (job && job.done && !job.ok && job.to == st.latest && newer) return _('The update to %s did not finish').format(job.to);
			if (st.why == 'interrupted') return _('Update interrupted');
			if (this.upd.checking) return _('Checking…');
			if (st.status == 'error') return _('Could not check');
			if (st.status == 'never') return _('Not checked yet');
			if (newer) return _('%s available').format(st.latest);
			if (!st.current || !st.latest) return _('Update status is unknown');
			if (newerThanChannel) return _('Installed version is newer than the release channel (%s > %s).').format(st.current, st.latest);
			return _('Up to date');
		};
		const statusClass = running ? '' : st.status == 'error' || [ 'interrupted', 'cleanup_pending' ].includes(st.why) ? 'u-warn' : newer ? 'u-upd-new' : 'u-ok';
		rows.push(E('div', { class: 'u-upd-ver' }, [
			E('div', {}, [ E('span', { class: 'u-muted' }, [ _('Installed') ]), E('strong', {}, [ st.current || _('Unknown') ]) ]),
			E('div', {}, [ E('span', { class: 'u-muted' }, [ _('Latest') ]), E('strong', {}, [ st.latest || _('Unknown') ]) ]),
			E('div', { class: 'u-upd-state' }, [
				E('span', { class: statusClass }, [ statusText() ]),
				st.checked ? E('span', { class: 'u-muted' }, [ _('Checked %s').format(this.updAgo(st.checked)) ]) : ''
			])
		]));

		if (st.status == 'error')
			rows.push(E('p', { class: 'u-warn' }, [ this.updError(st.error) ]));
		if ([ 'interrupted', 'cleanup_pending', 'split_update', 'split_mismatch', 'split_preflight' ].includes(st.why))
			rows.push(E('p', { class: 'u-warn' }, [ this.updError(st.why) ]));
		else if (newer && st.can_install === false && st.why && st.why != 'running' && st.why != 'no_update')
			rows.push(E('p', { class: 'u-warn' }, [ this.updError(st.why) ]));

		if (running || (job && job.done && !job.ok && ((job.to == st.latest && newer) || job.recovery || cleanupError)) || doneOk) {
			rows.push(E('div', { class: 'u-upd-progress' }, [
				running ? E('p', {}, [ _('You can close this page. The update continues on the router.') ]) : '',
				job && job.done && !job.ok && !cleanupError ? E('p', { class: job.rolled_back && st.current == job.from ? 'u-ok' : 'u-warn' }, [
					job.rolled_back && st.current == job.from
						? _('%s was put back and is running.').format(job.from)
						: job.unchanged ? _('%s is still running.').format(job.from)
						: job.error == 'rollback_failed'
							? [ this.updError('rollback_failed'), job.reason && job.reason != this.updError('rollback_failed') ? job.reason : '' ].filter(Boolean).join(' ')
							: job.reason || this.updError(job.error)
				]) : '',
				doneOk
					? E('p', { class: 'u-ok' }, [ job.recovery && !keptTarget ? _('Reload the page to use the restored version.') : _('Reload the page to use the new version.'), ' ',
						E('button', { type: 'button', class: 'btn', click: () => location.reload() }, [ _('Reload') ]) ])
					: '',
				this.updSteps(job)
			]));
		}

		if (st.why == 'interrupted' && !running) {
			if (this.managementWritable !== false) {
				rows.push(E('div', { class: 'u-upd-actions' }, [
					E('button', { type: 'button', class: 'btn cbi-button-action', click: () => this.confirmRestore() }, [ _('Restore previous version') ])
				]));
			} else {
				rows.push(E('p', { class: 'u-muted' }, [ _('Restoring a version requires administrator write access.') ]));
			}
		} else if (st.why == 'cleanup_pending' && !running) {
			if (this.managementWritable !== false) {
				rows.push(E('div', { class: 'u-upd-actions' }, [
					E('button', { type: 'button', class: 'btn cbi-button-action', click: (ev) => this.retryCleanup(ev) }, [ _('Retry cleanup') ])
				]));
			} else {
				rows.push(E('p', { class: 'u-muted' }, [ _('Finishing update cleanup requires administrator write access.') ]));
			}
		}

		const notes = this.updNotes(st.notes, st.more);
		if (notes) rows.push(notes);

		if (st.status == 'ok' || st.status == 'error' || st.status == 'never') {
			if (this.managementWritable === false) {
				rows.push(E('p', { class: 'u-muted' }, [ _('Changing updates requires administrator write access.') ]));
				if (this.upd.error) rows.push(E('p', { class: 'u-warn' }, [ this.upd.error ]));
			} else {
				const sw = E('input', { type: 'checkbox', class: 'u-toggle', role: 'switch', 'aria-label': _('Check for updates automatically'),
					checked: st.auto ? '' : null, disabled: this.upd.saving ? '' : null,
					change: async (ev) => {
						const on = ev.currentTarget.checked;
						this.upd.saving = true;
						try {
							const r = await callUpdateAuto(on);
							if (!r?.ok) throw new Error();
							st.auto = on;
							this.upd.error = null;
						} catch (e) {
							ev.currentTarget.checked = !on;
							this.upd.error = _('Could not save this setting.');
						} finally {
							this.upd.saving = false;
							this.drawUpdates();
						}
					} });
				rows.push(E('div', { class: 'u-upd-auto' }, [
					E('span', {}, [ E('strong', {}, [ _('Check for updates automatically') ]), E('span', { class: 'u-muted' }, [ _('Every 6 hours') ]) ]),
					E('label', { class: 'u-fcheck u-ftoggle' }, [ sw ])
				]));
				rows.push(E('p', { class: 'u-muted' }, [ _('The router asks the EasyWRT release site for the latest signed version. No network details are sent.') ]));
				if (this.upd.error) rows.push(E('p', { class: 'u-warn' }, [ this.upd.error ]));

				const actions = [];
				actions.push(E('button', { type: 'button', class: 'btn', disabled: this.upd.checking || running ? '' : null, click: () => this.checkUpdates() },
					[ this.upd.checking ? _('Checking…') : _('Check now') ]));
				if (newer && st.can_install && !running && !this.upd.checking) {
					actions.push(E('button', { type: 'button', class: 'btn cbi-button-action', click: () => this.confirmUpdate() }, [ _('Update now') ]));
				}
				actions.push(E('span', { class: 'u-muted' }, [ _('Only installs when you choose Update now.') ]));
				rows.push(E('div', { class: 'u-upd-actions' }, actions));
			}
		}
		rows.push(E('p', { class: 'u-muted u-upd-foot' }, [ _('Release metadata is verified with the router\'s OpenWrt usign key before anything is downloaded or installed.') ]));

		this.updBody.replaceChildren(...rows);
		this.scheduleUpdatePoll(running);
	},

	scheduleUpdatePoll(running) {
		if (this.upd.poll) { clearTimeout(this.upd.poll); this.upd.poll = null; }
		if (!running) return;
		this.upd.poll = setTimeout(() => { this.upd.poll = null; this.refreshUpdates(); }, 1500);
	},

	async refreshUpdates() {
		if (this.upd.busy) return;
		this.upd.busy = true;
		try {
			const st = await callUpdateStatus();
			if (st) this.upd.status = st;
		} catch (e) {
			this.upd.error = _('Could not read the update status.');
		} finally {
			this.upd.busy = false;
			this.drawUpdates();
		}
	},

	async checkUpdates() {
		if (this.managementWritable === false || this.upd.checking) return;
		this.upd.checking = true;
		this.upd.error = null;
		this.drawUpdates();
		try {
			const st = await callUpdateCheck();
			if (st) this.upd.status = st;
		} catch (e) {
			this.upd.error = _('Could not check for updates.');
		} finally {
			this.upd.checking = false;
			this.drawUpdates();
		}
	},

	async retryCleanup(ev) {
		if (this.managementWritable === false) return;
		const btn = ev?.currentTarget;
		if (btn) btn.disabled = true;
		this.upd.error = null;
		try {
			const r = await callUpdateInstall();
			if (!r?.ok) throw new Error(r?.error || 'recovery');
			const st = await callUpdateStatus();
			if (st) this.upd.status = st;
			this.drawUpdates();
		} catch (e) {
			this.upd.error = this.updError(e?.message || 'recovery');
			this.drawUpdates();
		}
	},

	confirmRestore() {
		const st = this.upd.status;
		if (!st || st.why !== 'interrupted' || this.managementWritable === false) return;
		const from = st.job?.from || st.current || _('the previous version');
		const start = E('button', { type: 'button', class: 'btn cbi-button-action', click: async (ev) => {
			ev.currentTarget.disabled = true;
			try {
				const r = await callUpdateInstall();
				if (!r?.ok) throw new Error(r?.error || 'recovery');
				ui.hideModal();
				this.upd.status = await callUpdateStatus();
				this.upd.error = null;
				this.drawUpdates();
			} catch (e) {
				ui.hideModal();
				this.upd.error = this.updError(e?.message || 'recovery');
				this.drawUpdates();
			}
		} }, [ _('Restore previous version') ]);
		ui.showModal(_('Restore the previous version?'), [
			E('p', {}, [ _('The interrupted update is restored to %s. The web interface may lose its connection for a moment. Your settings are kept.').format(from) ]),
			E('div', { class: 'button-row' }, [
				E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Cancel') ]),
				start
			])
		]);
	},

	confirmUpdate() {
		const st = this.upd.status;
		if (this.managementWritable === false || !st?.can_install) return;
		const start = E('button', { type: 'button', class: 'btn cbi-button-action', click: async (ev) => {
			ev.currentTarget.disabled = true;
			try {
				const r = await callUpdateInstall();
				if (!r?.ok) throw new Error(r?.error || 'install');
				ui.hideModal();
				this.upd.status = await callUpdateStatus();
				this.drawUpdates();
			} catch (e) {
				ui.hideModal();
				this.upd.error = this.updError(e?.message || 'install');
				this.drawUpdates();
			}
		} }, [ _('Update to %s').format(st.latest) ]);
		ui.showModal(_('Update EasyWRT to %s?').format(st.latest), [
			E('p', {}, [ _('The web interface restarts during the update, so this page loses its connection for a moment. Your settings are kept.') ]),
			E('p', {}, [ _('If the new version does not start or answer, the router puts %s back automatically.').format(st.current) ]),
			E('div', { class: 'button-row' }, [
				E('button', { type: 'button', class: 'btn', click: () => ui.hideModal() }, [ _('Cancel') ]),
				start
			])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
