'use strict';
'require view';
'require ui';
'require uci';
'require rpc';
'require cortex.data as data';
'require cortex.set as set';

/*
 * Guided setup (admin/settings/onboarding). Progress is stored by
 * easywrt.addons.onboarding_save as non-secret fields only. This view never
 * redirects on its own and never changes network or package state without
 * an explicit action. Licensed to the public under the Apache License 2.0.
 */

const callInventory = rpc.declare({ object: 'easywrt.addons', method: 'inventory' });
const callReview = rpc.declare({ object: 'easywrt.addons', method: 'review', params: [ 'ids', 'operation' ] });
const callApply = rpc.declare({ object: 'easywrt.addons', method: 'apply', params: [ 'ids', 'operation', 'confirm' ], reject: true });
const callModeReview = rpc.declare({ object: 'easywrt.addons', method: 'mode_review', params: [ 'mode' ] });
const callModeApply = rpc.declare({ object: 'easywrt.addons', method: 'mode_apply', params: [ 'mode', 'confirm' ], reject: true });
const callOnboarding = rpc.declare({ object: 'easywrt.addons', method: 'onboarding' });
const callOnboardingSave = rpc.declare({ object: 'easywrt.addons', method: 'onboarding_save',
	params: [ 'state', 'step', 'mode', 'addons' ] });
const callJobStatus = rpc.declare({ object: 'easywrt.addons', method: 'job_status', params: [ 'id' ], reject: true });
const callFeatureReview = rpc.declare({ object: 'easywrt.addons', method: 'feature_review', params: [ 'feature' ] });
const callFeatureApply = rpc.declare({ object: 'easywrt.addons', method: 'feature_apply', params: [ 'feature', 'confirm' ], reject: true });
const callDependencies = rpc.declare({ object: 'easywrt', method: 'dependencies' });
const SNAPSHOT_FAILED = {};

const FEATURE_BY_ADDON = {
	traffic: 'activity', history: 'history', latency: 'measurements', clientid: 'clients',
	chanai: 'channels', speedtest: 'measurements', adguard: 'protection'
};
/* AdGuard Home's router sign-in needs its own packages (python3, bcrypt) */
const EXTRA_FEATURES = { adguard: [ 'protection_pairing' ] };
const FEATURE_TITLE = {
	activity: _('Traffic accounting'), history: _('Historical throughput'), measurements: _('Speed tests and latency'),
	clients: _('Client identification'), channels: _('Channel AI'), protection: _('AdGuard Home connection packages'),
	protection_pairing: _('AdGuard Home router sign-in packages')
};
const ADDON_DEPS = { usteer: [ 'wifi' ], chanai: [ 'wifi' ], cloud: [ 'storage' ] };
const MODE_TITLE = { single: _('Single AP'), multiap: _('Multi AP'), router: _('Router only') };
const PACKAGE_NAMES = {
	wifi: _('Wi-Fi controls'), multiap: _('Access Points'), speedtest: _('Speed Test'),
	adguard: _('AdGuard Home'), usteer: _('uSteer'), traffic: _('Traffic Analytics'),
	cloud: _('Cloud History'), storage: _('Storage & Cloud'), history: _('Traffic History'),
	sqm: _('Smart Queue'), latency: _('Latency Monitor'), dns: _('DNS Activity'),
	clientid: _('Device Names'), chanai: _('Channel AI')
};
/* Narrow screens keep the step list visible above the content instead of hiding the sidebar. */
const MOBILE_STEPS_CSS = '@media(max-width:768px){' +
	'.u-wiz-side{display:block;position:static;height:auto;gap:0;padding:0 0 12px;border-right:0;overflow:visible}' +
	'.u-wiz-side>.u-wiz-brand,.u-wiz-side>.u-muted,.u-wiz-side>.u-wiz-skip{display:none}' +
	'.u-wiz-steps{display:flex;gap:4px;overflow-x:auto;padding:0 0 2px}' +
	'.u-wiz-steps li{flex:none}.u-wiz-steps li+li::before{display:none}' +
	'.u-wiz-steps button{width:auto;min-height:40px;padding:4px 8px;font-size:12px}' +
	'.u-wiz-dot{width:24px;height:24px}' +
	'.u-wiz-prog button.u-wiz-skip-sm{min-height:40px;padding:0 4px;align-items:center}}';
const ENC_LABEL = {
	none: _('Open'), owe: _('Enhanced Open'), psk: _('WPA'), psk2: _('WPA2'), sae: _('WPA3'),
	'sae-mixed': _('WPA2/WPA3'), 'psk-mixed': _('WPA/WPA2')
};
const STEP_TITLES = {
	1: _('Connection'), 2: _('Router use'), 3: _('Plugins'), 4: _('Review and install'),
	5: _('Configure Wi-Fi'), 6: _('Connect APs'), 7: _('Done')
};

function sections(config, type) {
	try { return uci.sections(config, type) || []; }
	catch (e) { return []; }
}

function isSessionError(e) {
	return /session|expired|denied|permission|-32002/i.test(String(e?.message ?? e ?? ''));
}

function text(v, fallback) {
	return v == null || v === '' ? (fallback || '') : String(v);
}

/* Plain feature names for package ids; internal package names never reach the page. */
function packageName(id, fallback) {
	const key = String(id || '');
	if (PACKAGE_NAMES[key]) return PACKAGE_NAMES[key];
	const slug = key.replace(/^easywrt-(?:addon-)?/, '').replace(/[-_]+/g, ' ').trim();
	const label = slug || text(fallback, key);
	return label ? label.charAt(0).toUpperCase() + label.slice(1) : key;
}

function plainText(value) {
	return text(value, '').replace(/\beasywrt-(?:addon-)?([a-z0-9][a-z0-9_-]*)\b/gi, (m, slug) => packageName(slug));
}

function packageLabel(id, p, it) {
	const raw = text(p?.name || it?.name, '');
	if (raw && raw !== id && !/^easywrt-/.test(raw)) return raw;
	return packageName(id, raw || id);
}

function normalizeModeReview(raw, target) {
	const src = raw && typeof raw === 'object' ? raw : {};
	const list = (v) => Array.isArray(v) ? v.map((x) => typeof x === 'string' ? x.trim() : '').filter(Boolean) : [];
	const items = Array.isArray(src.items) ? src.items.filter((x) => x && typeof x === 'object').map((x) => {
		const action = [ 'install', 'remove', 'keep' ].includes(x.action) ? x.action : null;
		if (!action) return null;
		const id = typeof x.id === 'string' ? x.id.trim() : '';
		return { id, name: text(x.name, id), action, reason: text(x.reason, '') };
	}).filter(Boolean) : [];
	const ok = src.ok !== false;
	return {
		ok,
		current: src.current || null,
		target: src.target || target,
		items,
		install_ids: list(src.install_ids),
		remove_ids: list(src.remove_ids),
		blockers: list(src.blockers),
		warnings: list(src.warnings),
		can_apply: ok && src.can_apply === true,
		reason: text(src.reason, '') || null,
		operation: 'mode'
	};
}

function jobObject(raw) {
	if (!raw || typeof raw !== 'object') return null;
	const inner = raw.job && typeof raw.job === 'object' ? raw.job : null;
	const job = inner ? Object.assign({}, raw, inner) : raw;
	const out = Object.assign({}, job);
	if (raw.result && typeof raw.result === 'object') Object.assign(out, raw.result);
	if (inner && inner.result && typeof inner.result === 'object') Object.assign(out, inner.result);
	if (inner) out.job = inner;
	return out;
}

function jobDone(job) {
	return !!job && (job.done === true || [ 'done', 'completed', 'complete', 'failed', 'error' ].includes(job.status));
}

function jobProgress(job) {
	if (!job) return _('Installing packages…');
	const msg = typeof job.message === 'string' && job.message.trim() ? job.message.trim()
		: typeof job.progress === 'string' && job.progress.trim() ? job.progress.trim() : '';
	if (msg) return msg;
	if (Array.isArray(job.steps) && job.steps.length) {
		const cur = job.steps.find((s) => s && (s.status === 'running' || s.status === 'pending')) || job.steps[job.steps.length - 1];
		if (cur && typeof cur.text === 'string' && cur.text.trim()) return cur.text.trim();
	}
	if (typeof job.percent === 'number' && Number.isFinite(job.percent))
		return _('Installing packages… %d%%').format(Math.round(job.percent));
	return _('Installing packages…');
}

function isAcceptedJob(raw) {
	return !!raw && typeof raw === 'object' && raw.ok === true && raw.accepted === true &&
		raw.job && typeof raw.job === 'object' && text(raw.job.id);
}

function kbText(kb) {
	if (kb == null || !Number.isFinite(+kb)) return _('Unknown');
	return data.fmtBytes(+kb * 1024);
}

function encLabel(value) {
	const base = String(value || 'none').split('+')[0];
	return ENC_LABEL[base] || base;
}

function bandLabel(dev) {
	const b = String(dev?.band || dev?.hwmode || '');
	if (b === '2g' || b === '11g' || b === '11b') return '2.4 GHz';
	if (b === '5g' || b === '11a') return '5 GHz';
	if (b === '6g' || b === '11ax6') return '6 GHz';
	return '';
}

function unique(list) {
	const out = [];
	(list || []).forEach((x) => { if (x && !out.includes(x)) out.push(x); });
	return out;
}

async function routeWritable(path) {
	if (typeof ui == 'undefined' || !ui.menu || typeof ui.menu.load != 'function') return true;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false && node.readonly !== true;
	} catch (e) { return false; }
}

return view.extend({
	load() {
		return Promise.all([
			set.useStyles(),
			set.loadOpt([ 'system', 'network', 'wireless', 'firewall' ]),
			Promise.resolve(set.timezones()).catch(() => ({})),
			data.info(),
			data.board(),
			data.radios(),
			data.ifaces(),
			Promise.resolve(callInventory()).catch(() => null),
			Promise.resolve(callOnboarding()).catch(() => null),
			routeWritable([ 'admin', 'settings', 'onboarding' ]),
			typeof data.load == 'function' ? Promise.resolve(data.load(false, { bandwidth: false })).catch(() => SNAPSHOT_FAILED) : Promise.resolve(null),
			Promise.resolve(callDependencies()).catch(() => null)
		]);
	},

	render(loaded) {
		const [ , configs, zones, info, board, radios, ifaces, inventory, onboarding, writable, snapshot, dependencies ] = loaded || [];
		this.readOnly = writable === false;
		this.configs = configs || [];
		this.zones = zones && typeof zones === 'object' ? zones : {};
		this.info = info || {};
		this.board = board || {};
		this.radios = radios || {};
		this.ifaces = ifaces || [];
		this.inv = inventory || null;
		this.snapUnknown = snapshot === SNAPSHOT_FAILED;
		this.snap = this.snapUnknown ? null : (snapshot || null);
		const sys = sections('system', 'system')[0] || {};
		this.basicsOriginal = { hostname: sys.hostname || '', zonename: sys.zonename || 'UTC' };
		this.basicsApplyPending = false;
		this.deps = dependencies || null;
		this.confirmedInstalled = new Set();
		this.onboarding = onboarding && onboarding.state ? onboarding : { state: 'none', step: null, mode: null, addons: [] };
		this.state = this.onboarding.state || 'none';
		this.mode = this.defaultMode();
		this.autoAdded = new Set();
		this.skipDeps = new Set();
		const saved = Array.isArray(this.onboarding.addons) ? this.onboarding.addons : [];
		this.addons = unique(saved).filter((id) => this.optionalIds().includes(id) && !this.isBroken(id) &&
			!this.isInstalled(id) && !this.depBlockedReason(id));
		this.addons.forEach((id) => this.autoIncludeDeps(id));
		const savedStep = this.state === 'in_progress' && this.onboarding.step ? Number(this.onboarding.step) : null;
		this.step = Math.min(7, Math.max(1, savedStep || 1));
		if (this.step > 4 && (this.missingIds().length > 0 || this.modeChanged() || this.featureIds().length > 0))
			this.step = 4;
		else if (!this.visibleSteps().includes(this.step)) {
			const earlier = this.visibleSteps().filter((n) => n < this.step);
			this.step = earlier.length ? earlier[earlier.length - 1] : 1;
		}
		this.review = null;
		this.reviewError = null;
		this.reviewLoading = false;
		this.reviewOperation = null;
		this.reviewSeq = 0;
		this.invSeq = 0;
		this.stepSeq = 0;
		this.plan = [];
		this.results = {};
		this.applyResult = null;
		this.blockedReason = '';
		this.applyConfirmed = false;
		this.applyIds = [];
		this.jobProgress = null;
		this.unavailableRoutes = new Set();
		this.permissionNotice = '';
		this.applying = false;
		this.saving = false;
		this.message = '';
		this.messageBad = false;
		this.skipped = false;
		this.completed = false;
		this.focusHeading = false;
		this.focusAlert = false;
		this.root = E('div', { class: 'u-wiz-page' });
		if (this.step === 4) this.reviewLoading = true;
		this.draw();
		if (!this.readOnly && this.step === 4) {
			const seq = this.stepSeq;
			this.loadReview().then(() => {
				if (seq === this.stepSeq && !this.readOnly && this.step === 4) this.draw();
			});
		}
		return this.root;
	},

	/* ---------- live facts ---------- */

	wifiDevices() {
		return sections('wireless', 'wifi-device');
	},

	wifiIfaces() {
		return sections('wireless', 'wifi-iface');
	},

	radioState() {
		const r = this.radios && typeof this.radios === 'object' ? Object.keys(this.radios).length : 0;
		const u = this.wifiDevices().length;
		if (r > 0 || u > 0) return 'present';
		if (this.configs.includes('wireless')) return 'none';
		if (Array.isArray(this.configs) && this.configs.length) return 'none';
		return 'unknown';
	},

	defaultMode() {
		const rstate = this.radioState();
		const draft = this.onboarding.mode;
		if ([ 'single', 'multiap', 'router' ].includes(draft) && !(draft === 'single' && rstate !== 'present'))
			return draft;
		const installed = this.inv?.mode;
		if (installed === 'multiap') return 'multiap';
		if (installed === 'wifi' && rstate === 'present') return 'single';
		return rstate === 'present' ? 'single' : 'router';
	},

	radioCount() {
		const r = this.radios && typeof this.radios === 'object' ? Object.keys(this.radios).length : 0;
		return r || this.wifiDevices().length;
	},

	radioBands() {
		const out = [];
		this.wifiDevices().forEach((d) => {
			const b = bandLabel(d);
			if (b && !out.includes(b)) out.push(b);
		});
		return out;
	},

	pkg(id) {
		return (this.inv?.packages || []).find((p) => p.id === id) || null;
	},

	optionalIds() {
		const ids = [ 'speedtest', 'adguard', 'usteer' ];
		const required = [ 'wifi', 'multiap' ];
		for (const p of (this.inv?.packages || [])) {
			const id = p && typeof p.id === 'string' ? p.id : '';
			if (id && !required.includes(id) && !ids.includes(id)) ids.push(id);
		}
		return ids;
	},

	installedMode() {
		const m = this.inv?.mode;
		if (m === 'multiap') return 'multiap';
		if (m === 'wifi' || m === 'single') return 'single';
		if (m === 'core' || m === 'router') return 'router';
		return null;
	},

	modeChanged() {
		const installed = this.installedMode();
		return !!installed && installed !== this.mode;
	},

	modeRemovesPackages() {
		const installed = this.installedMode();
		return installed === 'multiap' ? this.mode !== 'multiap' : installed === 'single' && this.mode === 'router';
	},

	caps() {
		return this.inv?.capabilities || {};
	},

	connection() {
		const snap = this.snap || {};
		const up = snap.uplink && typeof snap.uplink === 'object' ? snap.uplink : null;
		const rawIface = up?.iface;
		const name = typeof rawIface === 'string' ? rawIface
			: text(rawIface?.interface, text(rawIface?.['.name'], text(up?.interface, '')));
		const iface = (rawIface && typeof rawIface === 'object' ? rawIface : null) ||
			(this.ifaces || []).find((i) => i && (i.interface === name || i['.name'] === name)) || null;
		const upFlag = typeof iface?.up === 'boolean' ? iface.up
			: (typeof rawIface?.up === 'boolean' ? rawIface.up : null);
		const connected = !!up && upFlag !== false;
		const kind = up?.kind || 'wan';
		const gateway = text(up?.gateway, text(iface?.gateway, ''));
		const proto = text(up?.proto, text(iface?.proto, ''));
		let detail = '';
		if (connected) {
			if (kind === 'wifi') detail = _('Online through Wi-Fi (%s)').format(name || _('Wi-Fi'));
			else if (kind === 'repeater') detail = _('Online through a Wi-Fi repeater (%s)').format(name || _('Wi-Fi'));
			else if (kind === 'lan') detail = gateway
				? _('Online through the LAN gateway %s').format(gateway)
				: _('Online through the LAN (%s)').format(name || _('LAN'));
			else if (proto === 'pppoe') detail = _('Online through PPPoE (%s)').format(name || 'wan');
			else {
				const protoLabel = set.PROTO_LABEL?.[proto] || proto;
				detail = _('Online through WAN (%s)').format([ name || 'wan', protoLabel ].filter(Boolean).join(', '));
			}
		}
		const wans = Array.isArray(snap.wans) ? snap.wans.filter((w) => w && typeof w === 'object') : [];
		return { connected, detail, uplink: up, kind, ifaceName: name, gateway, proto, wans };
	},

	isOffline() {
		return this.caps().offline === true || (!!this.snap && !this.connection().connected);
	},

	isBroken(id) {
		const p = this.pkg(id);
		return !!p && (p.broken === true || p.state === 'broken' || (p.installed === true && p.action === 'unavailable'));
	},

	routeUsable(route) {
		return !!route && !(this.unavailableRoutes && this.unavailableRoutes.has(route));
	},

	isInstalled(id) {
		if (id == null) return false;
		if (this.isBroken(id)) return false;
		return this.confirmedInstalled.has(id) || !!this.pkg(id)?.installed;
	},

	requiredIds() {
		if (this.mode === 'single') return [ 'wifi' ];
		if (this.mode === 'multiap') return [ 'wifi', 'multiap' ];
		return [];
	},

	selectedIds() {
		const ids = this.requiredIds().slice();
		this.addons.forEach((id) => { if (!ids.includes(id)) ids.push(id); });
		return ids;
	},

	missingIds() {
		return this.selectedIds().filter((id) => !this.isInstalled(id));
	},

	featureFor(id) {
		return FEATURE_BY_ADDON[id] || null;
	},

	addonDeps(id) {
		const p = this.pkg(id);
		if (Array.isArray(p?.dependencies) && p.dependencies.length) return p.dependencies.slice();
		return (ADDON_DEPS[id] || []).slice();
	},

	featureMissing(feature, addonIds) {
		const list = this.deps?.missing?.[feature];
		if (Array.isArray(list)) return list.slice();
		if (feature === 'protection') {
			const installed = (addonIds || []).some((id) => this.isInstalled(id));
			if (installed || this.deps?.modules?.protection?.installed === true) return [];
		}
		return null;
	},

	depBlockedReason(id) {
		for (const dep of this.addonDeps(id)) {
			if (dep === 'wifi') {
				if (this.mode === 'router') return _('Requires Wi-Fi mode.');
				if (this.isInstalled('wifi') || this.requiredIds().includes('wifi')) continue;
				return _('Requires Wi-Fi controls.');
			}
			if (dep === 'storage') {
				if (this.isInstalled('storage')) continue;
				const sp = this.pkg('storage');
				if (!sp) return _('Requires Storage & Cloud.');
				if (this.isBroken('storage')) return sp.reason || _('Storage & Cloud needs repair.');
				if (sp.available !== true) return sp.reason || _('Storage & Cloud is not available right now.');
				continue;
			}
			if (this.isInstalled(dep)) continue;
			const dp = this.pkg(dep);
			if (dp && dp.available === true && !this.isBroken(dep)) continue;
			return dp?.reason || _('Requires %s.').format(dp?.name || dep);
		}
		return '';
	},

	addonInfo(id) {
		const p = this.pkg(id);
		if (!p) return null;
		const caps = this.caps();
		const offline = caps.offline === true;
		const lowStorage = caps.writable === false || (caps.free_kb != null && caps.free_kb <= 0) || (caps.tmp_kb != null && caps.tmp_kb <= 0);
		const installOff = !this.inv || (!offline && caps.install !== true);
		const installed = this.isInstalled(id);
		const broken = this.isBroken(id);
		const deps = this.addonDeps(id);
		const depReason = this.depBlockedReason(id);
		let disabled = false;
		let reason = '';
		if (broken) { disabled = true; reason = p.reason || _('Needs repair'); }
		else if (installed) { disabled = true; }
		else if (depReason) { disabled = true; reason = p.reason || depReason; }
		else if (lowStorage) {
			disabled = true;
			reason = caps.writable === false ? _('Router storage is not writable.')
				: _('Not enough free storage right now.');
		}
		else if (installOff) { disabled = true; reason = text(caps.reason, _('Package installation is not available right now.')); }
		else if (p.available !== true) {
			const depOnly = deps.length > 0 && /missing dependency/i.test(text(p.reason, ''));
			if (!depOnly) { disabled = true; reason = p.reason || _('Not available right now.'); }
		}
		const locked = id === 'storage' && this.addons.includes('cloud') && !installed;
		const feature = this.featureFor(id);
		const missing = feature ? this.featureMissing(feature, [ id ]) : null;
		return { p, installed, broken, disabled, locked, reason, deps, depReason, feature, missing,
			name: p.name || id, summary: p.summary || '' };
	},

	autoIncludeDeps(id) {
		for (const dep of this.addonDeps(id)) {
			if (dep === 'wifi' || dep === 'storage') continue;
			if (this.isInstalled(dep) || this.addons.includes(dep)) continue;
			if (this.optionalIds().includes(dep) && !this.depBlockedReason(dep)) {
				this.addons.push(dep);
				this.autoAdded.add(dep);
			}
		}
	},

	syncAddonSelection(id, checked) {
		if (checked) {
			if (!this.addons.includes(id)) this.addons.push(id);
			this.autoIncludeDeps(id);
			if (id === 'cloud' && !this.isInstalled('storage') && !this.addons.includes('storage')) {
				const sp = this.pkg('storage');
				if (sp && sp.available === true && !this.isBroken('storage')) {
					this.addons.push('storage');
					this.autoAdded.add('storage');
				}
			}
		} else {
			this.addons = this.addons.filter((x) => x !== id);
			if (id === 'cloud' && this.autoAdded.has('storage')) {
				this.addons = this.addons.filter((x) => x !== 'storage');
				this.autoAdded.delete('storage');
			}
			if (id === 'storage') this.autoAdded.delete('storage');
		}
	},

	/* OpenWrt packages that installed plugins still miss: [ { feature, packages, ids } ] */
	missingDeps() {
		const out = [];
		for (const p of (this.inv?.packages || [])) {
			if (!p?.id || !this.isInstalled(p.id)) continue;
			for (const f of [ this.featureFor(p.id), ...(EXTRA_FEATURES[p.id] || []) ].filter(Boolean)) {
				const missing = this.featureMissing(f, [ p.id ]);
				if (!Array.isArray(missing) || !missing.length) continue;
				const row = out.find((r) => r.feature === f);
				if (row) row.ids.push(p.id);
				else out.push({ feature: f, packages: missing, ids: [ p.id ] });
			}
		}
		return out;
	},

	featureIds() {
		const out = [];
		for (const id of this.addons) {
			if (this.isInstalled(id)) continue;
			for (const f of [ this.featureFor(id), ...(EXTRA_FEATURES[id] || []) ])
				if (f && !out.includes(f)) out.push(f);
		}
		/* missing packages of installed plugins, unless the user unticked them */
		if (!this.isOffline()) {
			for (const d of this.missingDeps())
				if (!this.skipDeps.has(d.feature) && !out.includes(d.feature)) out.push(d.feature);
		}
		return out;
	},

	featureName(feature, addonIds) {
		if (!addonIds?.length) {
			const d = this.missingDeps().find((r) => r.feature === feature);
			if (d) addonIds = d.ids;
		}
		if (FEATURE_TITLE[feature] && EXTRA_FEATURES.adguard.includes(feature)) return FEATURE_TITLE[feature];
		const names = (addonIds || []).map((id) => this.pkg(id)?.name || id);
		return names.length ? _('OpenWrt packages for %s').format(names.join(', ')) : _('OpenWrt packages');
	},

	visibleSteps() {
		const steps = [ 1, 2, 3, 4 ];
		const wifi = this.pkg('wifi');
		const ap = this.pkg('multiap');
		if (this.mode !== 'router' && this.radioState() === 'present' && this.isInstalled('wifi') && this.routeUsable(wifi?.route)) steps.push(5);
		if (this.mode === 'multiap' && this.isInstalled('multiap') && this.routeUsable(ap?.route)) steps.push(6);
		steps.push(7);
		return steps;
	},

	nextStep(from) {
		const steps = this.visibleSteps();
		return steps.find((n) => n > (from || this.step)) || 7;
	},

	prevStep(from) {
		const steps = this.visibleSteps().filter((n) => n < (from || this.step));
		return steps.length ? steps[steps.length - 1] : null;
	},

	/* ---------- persistence (non-secret fields only) ---------- */

	async saveOnboarding(args) {
		if (this.saving) return false;
		this.saving = true;
		if (this.root) this.draw();
		try {
			const r = await callOnboardingSave(args.state, args.step, args.mode, args.addons);
			if (r?.ok) {
				this.onboarding = r.onboarding || Object.assign({}, this.onboarding, args);
				this.state = this.onboarding.state || args.state;
				return true;
			}
			this.message = _('Could not save setup progress. Try again.');
			this.messageBad = true;
			return false;
		} catch (e) {
			this.message = _('Could not save setup progress. Try again.');
			this.messageBad = true;
			return false;
		} finally {
			this.saving = false;
		}
	},

	async persistProgress(step) {
		if (this.state !== 'complete' && this.state !== 'skipped') {
			const now = await Promise.resolve(callOnboarding()).catch(() => null);
			if (now && (now.state === 'complete' || now.state === 'skipped')) {
				this.message = _('Setup was finished in another tab or window. Reload this page to start it again.');
				this.messageBad = true;
				return false;
			}
		}
		return this.saveOnboarding({ state: 'in_progress', step: step || this.step, mode: this.mode,
			addons: this.addons.slice() });
	},

	async skip() {
		if (this.applying || this.saving) return;
		if (!(await this.saveOnboarding({ state: 'skipped' }))) { this.draw(); return; }
		if (this.applying) return;
		this.skipped = true;
		this.focusHeading = true;
		this.draw();
	},

	/* ---------- navigation ---------- */

	async showStep(step, opts) {
		if (this.applying || this.saving) return;
		const seq = ++this.stepSeq;
		this.message = '';
		this.messageBad = false;
		if (step <= 4) this.blockedReason = '';
		if (step !== 4) {
			this.reviewSeq = (this.reviewSeq || 0) + 1;
			this.reviewLoading = false;
		}
		this.step = step;
		this.focusHeading = true;
		if (step === 4 && !opts?.keepReview) {
			this.review = null;
			this.reviewError = null;
			this.reviewLoading = true;
			this.plan = [];
			this.results = {};
			this.applyResult = null;
			this.draw();
			await this.loadReview();
			if (seq !== this.stepSeq || this.applying) return;
			this.draw();
			return;
		}
		this.draw();
	},

	async back() {
		if (this.applying || this.saving) return;
		const prev = this.prevStep(this.step);
		if (prev) await this.showStep(prev);
	},

	async advance() {
		if (this.applying || this.saving) return;
		if (this.step === 1) return this.start();
		if (this.step === 4) {
			if (this.plan.length && !this.applyResult && !this.reviewLoading && !this.reviewError && this.review?.can_apply)
				return this.install();
			const blocked = (this.reviewError || this.plan.length) && !this.applyResult && !this.review?.can_apply
				? text(this.reviewError, text(this.review?.reason, _('Installation is unavailable right now.'))) : '';
			const next = this.nextStep(4);
			if (!(await this.persistProgress(next))) { this.draw(); return; }
			if (this.applying) return;
			await this.showStep(next);
			if (blocked) { this.blockedReason = blocked; this.draw(); }
			return;
		}
		const next = this.nextStep(this.step);
		if (!(await this.persistProgress(next))) { this.draw(); return; }
		if (this.applying) return;
		await this.showStep(next);
	},

	async start() {
		if (this.applying || this.saving || this.busy) return;
		const bf = this.basicsForm, pf = this.pwForm;
		if (!bf || !pf) return;
		const basicsOk = bf.validate();
		const pv = pf.values();
		const wantPw = !!(pv.pw || pv.pw2);
		const pwOk = wantPw ? pf.validate() : true;
		if (!basicsOk || !pwOk) return;
		const sys = sections('system', 'system')[0] || {};
		const sid = sys['.name'];
		const v = bf.values();
		const orig = this.basicsOriginal || { hostname: sys.hostname || '', zonename: sys.zonename || 'UTC' };
		const hostChanged = v.hostname !== orig.hostname;
		const zoneChanged = v.zonename !== orig.zonename;
		this.busy = true;
		this.message = '';
		this.messageBad = false;
		try {
			const ch = typeof uci.changes === 'function' ? await uci.changes().catch(() => null) : null;
			if (!this.basicsApplyPending && ch?.system?.length) this.basicsApplyPending = true;
			if (wantPw) {
				const ok = await Promise.resolve(set.setPassword('root', pv.pw)).catch(() => false);
				if (!ok) {
					this.basicsDraft = { hostname: v.hostname, zonename: v.zonename };
					this.message = _('The password could not be set. Try again.');
					this.messageBad = true;
					this.busy = false;
					this.draw();
					return;
				}
				pf.rows.forEach((f) => { if (f.key && f.set) f.set(''); });
				if (typeof document !== 'undefined') {
					document.getElementById('u-nopw')?.remove();
					document.querySelector('#u-header .u-setpw')?.remove();
				}
			}
			if (hostChanged || zoneChanged) {
				if (hostChanged) set.put('system', sid, 'hostname', v.hostname);
				if (zoneChanged) {
					set.put('system', sid, 'zonename', v.zonename);
					set.put('system', sid, 'timezone', this.zones[v.zonename]?.tzstring || 'UTC0');
				}
				await uci.save();
				this.basicsApplyPending = true;
				this.basicsOriginal = { hostname: v.hostname, zonename: v.zonename };
			}
			this.basicsDraft = null;
			if (!(await this.persistProgress(2))) { this.busy = false; this.draw(); return; }
			if (this.applying) { this.busy = false; return; }
			this.busy = false;
			/* LuCI reloads the page once the change is applied, which resumes at step 2 */
			if (this.basicsApplyPending) {
				await ui.changes.init();
				ui.changes.apply(true);
				this.basicsApplyPending = false;
			}
			await this.showStep(2);
		} catch {
			this.basicsDraft = { hostname: v.hostname, zonename: v.zonename };
			this.message = _('Could not save these settings. Try again.');
			this.messageBad = true;
			this.busy = false;
			this.draw();
		} finally {
			this.busy = false;
		}
	},

	/* ---------- review and install ---------- */

	async loadReview() {
		const seq = (this.reviewSeq = (this.reviewSeq || 0) + 1);
		this.reviewError = null;
		this.reviewLoading = true;
		this.reviewOperation = null;
		const missing = this.missingIds();
		const features = this.featureIds();
		const needsMode = this.modeChanged();
		const offline = this.isOffline();
		if (missing.length === 0 && !needsMode && features.length === 0) {
			this.review = { ok: true, ids: [], items: [], blockers: [], warnings: [], can_apply: false,
				reason: null, operation: 'install', plan: [], featurePlans: [] };
			this.plan = [];
			this.reviewLoading = false;
			return;
		}
		let base = null;
		if (needsMode) {
			let rawMode = null;
			let modeFailed = false;
			const noModeRpc = typeof callModeReview !== 'function';
			if (!noModeRpc) {
				try { rawMode = await callModeReview(this.mode); }
				catch (e) { modeFailed = true; }
			}
			if (seq !== this.reviewSeq) return;
			if (!noModeRpc && !modeFailed && rawMode && typeof rawMode === 'object') {
				const modeReview = normalizeModeReview(rawMode, this.mode);
				const addonIds = missing.filter((id) => id !== 'wifi' && id !== 'multiap');
				let addonReview = null;
				const modeIds = modeReview.install_ids.filter((id) => !addonIds.includes(id));
				if (addonIds.length) {
					try { addonReview = await callReview(modeIds.concat(addonIds)); }
					catch (e) { addonReview = null; }
					if (seq !== this.reviewSeq) return;
					if (!addonReview || typeof addonReview !== 'object') {
						this.review = null;
						this.reviewError = _('Could not check what will be installed. Try again, or continue with what is already installed.');
						this.focusAlert = true;
						this.reviewLoading = false;
						return;
					}
				}
				const addonItems = addonReview && Array.isArray(addonReview.items)
					? addonReview.items.filter((it) => it && !modeIds.includes(it.id)) : [];
				const addonBlockers = addonReview && Array.isArray(addonReview.blockers) ? addonReview.blockers : [];
				const addonWarnings = addonReview && Array.isArray(addonReview.warnings) ? addonReview.warnings : [];
				const addonCan = !addonReview || (addonReview.ok !== false && addonReview.can_apply === true);
				const blockers = modeReview.blockers.slice();
				addonBlockers.forEach((b) => { if (!blockers.includes(b)) blockers.push(b); });
				const warnings = modeReview.warnings.slice();
				addonWarnings.forEach((w) => { if (!warnings.includes(w)) warnings.push(w); });
				const reason = !addonCan && addonReview
					? (text(addonReview.reason, '') || addonBlockers[0] || modeReview.reason)
					: modeReview.reason;
				base = {
					ok: modeReview.ok && (!addonReview || addonReview.ok !== false),
					ids: addonIds.slice(),
					addonIds: addonIds.slice(),
					items: modeReview.items.concat(addonItems.filter((it) => it && typeof it === 'object')),
					blockers,
					warnings,
					can_apply: modeReview.ok && modeReview.can_apply && addonCan,
					reason,
					operation: 'mode',
					install_ids: modeReview.install_ids,
					remove_ids: modeReview.remove_ids,
					target: modeReview.target
				};
				this.reviewOperation = 'mode';
			} else if (this.modeRemovesPackages() || (missing.length === 0 && features.length === 0)) {
				this.review = null;
				this.reviewError = noModeRpc ? _('Mode changes are not available on this router.')
					: _('Could not check what will be installed. Try again, or continue with what is already installed.');
				this.focusAlert = true;
				this.reviewLoading = false;
				return;
			}
		}
		if (!base) {
			const ids = missing.slice();
			let r = null;
			if (ids.length) {
				try { r = await callReview(ids); }
				catch (e) { r = null; }
				if (seq !== this.reviewSeq) return;
				if (!r || typeof r !== 'object') {
					this.review = null;
					this.reviewError = _('Could not check what will be installed. Try again, or continue with what is already installed.');
					this.focusAlert = true;
					this.reviewLoading = false;
					return;
				}
			}
			base = {
				ok: !r || r.ok !== false,
				ids: ids,
				addonIds: ids,
				items: r && Array.isArray(r.items) ? r.items : [],
				blockers: r && Array.isArray(r.blockers) ? r.blockers.slice() : [],
				warnings: r && Array.isArray(r.warnings) ? r.warnings.slice() : [],
				can_apply: !r || (r.ok !== false && r.can_apply === true),
				reason: r ? text(r.reason, '') || null : null,
				operation: r?.operation || 'install'
			};
			this.reviewOperation = base.operation;
		}
		const blockers = base.blockers.slice();
		const warnings = base.warnings.slice();
		const addWarning = (w) => { if (w && !warnings.includes(w)) warnings.push(w); };
		let featureCan = true;
		const featurePlans = [];
		for (const feature of features) {
			const addonIdsForFeature = this.addons.filter((id) => !this.isInstalled(id) && this.featureFor(id) === feature);
			const depsMissing = this.featureMissing(feature, addonIdsForFeature);
			const name = this.featureName(feature, addonIdsForFeature);
			if (offline) {
				featurePlans.push({ feature, name, packages: depsMissing || [], canApply: false, skippedOffline: true,
					reason: _('OpenWrt packages will be skipped while offline. You can install them later in Settings → Management.') });
				continue;
			}
			let fr = null;
			if (typeof callFeatureReview === 'function') {
				try { fr = await callFeatureReview(feature); }
				catch (e) { fr = null; }
				if (seq !== this.reviewSeq) return;
			}
			const fBlockers = fr && Array.isArray(fr.blockers) ? fr.blockers.filter(Boolean) : [];
			const fWarnings = fr && Array.isArray(fr.warnings) ? fr.warnings.filter(Boolean) : [];
			fWarnings.forEach(addWarning);
			const missingPkgs = fr && Array.isArray(fr.missing) ? fr.missing.slice()
				: (Array.isArray(depsMissing) ? depsMissing.slice() : null);
			if (fr && fr.ok === false) {
				const reason = text(fr.reason, text(fBlockers[0], _('OpenWrt packages for this feature could not be checked.')));
				if (!blockers.includes(reason)) blockers.push(reason);
				featureCan = false;
				featurePlans.push({ feature, name, packages: missingPkgs || [], canApply: false, skippedOffline: false, reason });
				continue;
			}
			if (fr) {
				if (fr.can_apply === true) {
					featurePlans.push({ feature, name, packages: missingPkgs || [], canApply: true, skippedOffline: false, reason: null });
					continue;
				}
				const reason = text(fr.reason, text(fBlockers[0], ''));
				const nothingToDo = (missingPkgs && missingPkgs.length === 0) || /already|no change|nothing/i.test(reason);
				if (!nothingToDo) {
					if (reason && !blockers.includes(reason)) blockers.push(reason);
					featureCan = false;
					featurePlans.push({ feature, name, packages: missingPkgs || [], canApply: false, skippedOffline: false, reason });
				}
				continue;
			}
			const needed = missingPkgs == null || missingPkgs.length > 0;
			if (needed) featurePlans.push({ feature, name, packages: missingPkgs || [], canApply: true, skippedOffline: false, reason: null });
		}
		const plan = [];
		if (base.operation === 'mode' && needsMode) {
			plan.push({ key: 'mode', kind: 'mode', id: 'mode', mode: this.mode,
				name: MODE_TITLE[this.mode] || _('Mode'), detail: _('Change router mode'), packages: [] });
		}
		const addonOrder = [];
		const addInOrder = (id) => {
			if (addonOrder.includes(id) || !base.addonIds.includes(id)) return;
			this.addonDeps(id).forEach(addInOrder);
			addonOrder.push(id);
		};
		base.addonIds.forEach(addInOrder);
		for (const id of addonOrder) {
			if (this.isInstalled(id)) continue;
			const p = this.pkg(id);
			const required = this.requiredIds().includes(id);
			plan.push({ key: 'addon:' + id, kind: 'addon', id, name: p?.name || id,
				detail: required ? _('Required for %s').format(MODE_TITLE[this.mode] || _('setup')) : _('Optional plugin'),
				packages: [] });
		}
		for (const fp of featurePlans) {
			plan.push({ key: 'feature:' + fp.feature, kind: 'feature', id: fp.feature, name: fp.name,
				detail: fp.skippedOffline ? fp.reason
					: (fp.packages.length ? _('OpenWrt packages: %s').format(fp.packages.join(', '))
						: _('OpenWrt packages needed by this plugin')),
				packages: fp.packages.slice(), skippedOffline: fp.skippedOffline, blocked: !fp.canApply && !fp.skippedOffline,
				reason: fp.reason || '' });
		}
		const reason = text(base.reason, '') || blockers[0] || null;
		this.plan = plan;
		this.review = Object.assign({}, base, {
			blockers, warnings, can_apply: base.can_apply && featureCan,
			reason, plan, featurePlans
		});
		this.reviewLoading = false;
	},

	async refreshInventory(retries = 0) {
		const seq = (this.invSeq = (this.invSeq || 0) + 1);
		for (let attempt = 0; ; attempt++) {
			try {
				const inv = await callInventory();
				if (seq === this.invSeq && inv) { this.inv = inv; return true; }
				if (seq !== this.invSeq) return false;
			} catch (e) {}
			if (attempt >= retries) return false;
			await new Promise((resolve) => setTimeout(resolve, this.jobPollMs ?? 1000));
			if (seq !== this.invSeq) return false;
		}
	},

	async pollJob(id, onProgress) {
		if (typeof callJobStatus !== 'function')
			return { ok: false, error: 'unavailable', reason: _('The router cannot report progress for this installation.') };
		const deadline = Date.now() + (this.jobTimeoutMs ?? 120000);
		this.statusFailures = 0;
		const TIMEOUT = {};
		const timeoutResult = () => ({ ok: false, error: 'timeout', reason: _('The installation is still running. Reload this page to check the result.') });
		for (;;) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) return timeoutResult();
			let raw;
			let timer = null;
			try {
				raw = await Promise.race([
					callJobStatus(id),
					new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), remaining); })
				]);
			}
			catch (e) {
				/* rpcd reloads at the end of a job, so a few calls can fail */
				if (++this.statusFailures <= 5) {
					clearTimeout(timer);
					await new Promise((resolve) => setTimeout(resolve, this.jobPollMs ?? 1000));
					continue;
				}
				return { ok: false, error: 'status', reason: isSessionError(e)
					? _('Your login expired. Reload the page and sign in again to see the result.')
					: _('Could not check the installation progress. Check the router connection.') };
			}
			finally { if (timer) clearTimeout(timer); }
			this.statusFailures = 0;
			if (raw === TIMEOUT) return timeoutResult();
			if (raw && typeof raw === 'object' && raw.ok === false && !raw.job && raw.done !== true) {
				return { ok: false, error: text(raw.error, 'status'),
					reason: text(raw.reason, _('The router could not report the result of this installation.')) };
			}
			const job = jobObject(raw);
			if (!job) return { ok: false, error: 'status', reason: _('Could not read the installation progress.') };
			if (jobDone(job)) {
				if (job.ok === true) return Object.assign({ ok: true }, job);
				const blockers = Array.isArray(job.blockers) ? job.blockers : [];
				return Object.assign({ ok: false }, job, {
					reason: text(job.reason, text(raw?.reason, text(blockers[0], _('The installation did not finish.'))))
				});
			}
			if (onProgress) onProgress(job);
			if (Date.now() >= deadline) return timeoutResult();
			await new Promise((resolve) => setTimeout(resolve, this.jobPollMs ?? 1000));
		}
	},

	/* after an install the router reloads rpcd, so new pages can be missing from the menu for a few seconds */
	async refreshPermissions(retries = 0) {
		/* flushCache only clears the stored copy; LuCI also keeps the loaded menu in ui.menu.menu */
		try { if (typeof ui != 'undefined' && ui.menu && typeof ui.menu.flushCache === 'function') { ui.menu.flushCache(); ui.menu.menu = null; } } catch (e) {}
		if (typeof ui == 'undefined' || !ui.menu || typeof ui.menu.load != 'function') return true;
		let tree = null;
		try { tree = await ui.menu.load(); } catch (e) { tree = null; }
		const again = async () => {
			await new Promise((resolve) => setTimeout(resolve, this.jobPollMs ?? 1000));
			return this.refreshPermissions(retries - 1);
		};
		if (!tree) return retries > 0 ? again() : false;
		const nodeAt = (path) => path.reduce((n, k) => n?.children?.[k], tree);
		const onboarding = nodeAt([ 'admin', 'settings', 'onboarding' ]);
		if (!onboarding || onboarding.satisfied === false || onboarding.readonly === true) {
			if (retries > 0 && !onboarding?.readonly) return again();
			if (this.applying && onboarding?.readonly !== true) return false;
			this.readOnly = true;
			this.permissionNotice = _('Changing setup requires administrator write access. Ask an administrator to finish or skip setup.');
			return false;
		}
		this.readOnly = false;
		this.permissionNotice = '';
		const unavailable = new Set();
		for (const p of (this.inv?.packages || [])) {
			if (!p || !this.isInstalled(p.id) || !p.route) continue;
			const path = String(p.route).split('#')[0].split('/').filter(Boolean);
			const node = nodeAt(path);
			if (!node || node.satisfied === false) unavailable.add(p.route);
		}
		if (unavailable.size && retries > 0) return again();
		this.unavailableRoutes = unavailable;
		return true;
	},

	async executePlan(items) {
		const results = this.results || (this.results = {});
		for (const item of items) {
			if (item.kind === 'feature' && (item.skippedOffline || this.isOffline())) {
				item.result = { ok: true, skipped: true, reason: _('OpenWrt packages will be skipped while offline. You can install them later in Settings → Management.'), warnings: [] };
				results[item.key] = item.result;
				this.draw();
				continue;
			}
			if (item.blocked) {
				item.result = { ok: false, skipped: false, error: 'blocked', reason: item.reason || _('This item cannot be installed right now.'), warnings: [] };
				results[item.key] = item.result;
				this.draw();
				continue;
			}
			if (item.kind === 'feature' && !Object.keys(FEATURE_BY_ADDON).some((id) => this.isInstalled(id) &&
				(FEATURE_BY_ADDON[id] === item.id || (EXTRA_FEATURES[id] || []).includes(item.id)))) {
				item.result = { ok: true, skipped: true, noConsumer: true, reason: _('Skipped because no plugin that needs these packages is installed.'), warnings: [] };
				results[item.key] = item.result;
				this.draw();
				continue;
			}
			if (item.kind === 'addon' && this.isInstalled(item.id)) {
				item.result = { ok: true, skipped: true, reason: _('Already installed.'), warnings: [] };
				results[item.key] = item.result;
				this.draw();
				continue;
			}
			item.running = true;
			item.progress = '';
			item.result = null;
			this.draw();
			let r;
			try {
				const start = () => item.kind === 'mode' ? callModeApply(item.mode || this.mode, true)
					: item.kind === 'addon' ? callApply([ item.id ], 'install', true)
						: item.kind === 'feature' ? callFeatureApply(item.id, true)
							: { ok: false, reason: _('Unknown installation step.') };
				/* the previous job reloads rpcd when it ends, so the next call can briefly fail */
				for (let tries = 0; ; tries++) {
					try { r = await start(); break; }
					catch (e) {
						if (tries >= 5 || isSessionError(e)) throw e;
						await new Promise((resolve) => setTimeout(resolve, this.jobPollMs ?? 1000));
					}
				}
				if (isAcceptedJob(r)) {
					item.progress = jobProgress(r.job);
					this.jobProgress = item.progress;
					this.draw();
					r = await this.pollJob(text(r.job.id), (job) => {
						item.progress = jobProgress(job);
						this.jobProgress = item.progress;
						this.draw();
					});
				}
			} catch (e) {
				r = { ok: false, error: 'failed', reason: isSessionError(e)
					? _('Your login expired. Reload the page and sign in again; anything already started keeps running.')
					: _('The router did not answer. Check the connection, then retry.') };
			}
			if (!r || typeof r !== 'object') r = { ok: false, reason: _('The change did not start.') };
			if (item.kind === 'mode') {
				const refreshed = await this.refreshInventory(5);
				if (typeof ui?.menu?.flushCache === 'function') ui.menu.flushCache();
				await this.refreshPermissions(8);
				if (r.ok !== true && r.error === 'no_change') {
					r = { ok: true, reason: text(r.reason, _('Already in the requested mode.')), warnings: r.warnings };
				}
				if (r.ok === true && !refreshed) {
					r = { ok: false, error: 'refresh_failed',
						reason: _('The change finished, but the router did not report the new setup state. Reload the page to see it.') };
				} else if (r.ok === true && this.installedMode() && this.installedMode() !== (item.mode || this.mode)) {
					r = { ok: false, error: 'postcondition_failed',
						reason: _('The router did not switch to %s.').format(MODE_TITLE[item.mode || this.mode] || _('the selected mode')) };
				}
			} else if (item.kind === 'addon') {
				await this.refreshInventory(5);
				if (r.ok === true && this.isBroken(item.id)) {
					r = { ok: false, error: 'broken',
						reason: _('%s is installed but needs repair before it can be used.').format(this.pkg(item.id)?.name || item.id) };
				}
				if (r.ok === true) this.confirmedInstalled.add(item.id);
			} else if (item.kind === 'feature') {
				if (r.ok !== true && r.error === 'no_change') {
					r = { ok: true, skipped: true, reason: text(r.reason, _('No OpenWrt packages needed to be added.')), warnings: r.warnings };
				}
				if (r.ok === true) await this.refreshInventory(5);
			}
			item.running = false;
			item.progress = null;
			this.jobProgress = null;
			const blockers = Array.isArray(r.blockers) ? r.blockers.filter(Boolean) : [];
			const reason = text(r.reason, text(blockers[0], r.ok === true ? '' : _('The change did not finish.')));
			item.result = {
				ok: r.ok === true,
				skipped: r.skipped === true,
				error: r.error || null,
				reason,
				blockers,
				warnings: Array.isArray(r.warnings) ? r.warnings.slice() : []
			};
			results[item.key] = item.result;
			this.draw();
		}
	},

	buildApplyResult() {
		const items = this.plan.map((it) => {
			const res = this.results?.[it.key] || null;
			return {
				key: it.key, kind: it.kind, id: it.id, name: it.name, detail: it.detail,
				packages: it.packages || [],
				status: !res ? 'pending' : res.skipped ? 'skipped' : res.ok ? 'ok' : 'failed',
				reason: res?.reason || '', blockers: res?.blockers || [], warnings: res?.warnings || []
			};
		});
		const failed = items.filter((i) => i.status === 'failed');
		const succeeded = items.filter((i) => i.status === 'ok');
		const skipped = items.filter((i) => i.status === 'skipped');
		const installed = succeeded.filter((i) => i.kind === 'addon').map((i) => i.id);
		const allOk = failed.length === 0;
		const partial = succeeded.length > 0 || installed.length > 0;
		let reason;
		if (!allOk) {
			const f = failed[0];
			reason = partial
				? _('Finished %s. %s failed: %s').format(succeeded.map((x) => x.name).join(', ') || _('some items'), f.name, f.reason)
				: _('%s failed: %s').format(f.name, f.reason);
		} else if (skipped.length) reason = _('Finished with some items skipped.');
		else reason = _('Installation finished. Check each item below.');
		return {
			ok: allOk, partial, items, failed, installed, skipped,
			warnings: unique(items.flatMap((i) => i.warnings)),
			reason
		};
	},

	async install() {
		if (this.applying || this.saving || this.readOnly) return;
		if (this.reviewLoading || this.reviewError || !this.review?.can_apply || !this.plan?.length) {
			if (!this.reviewLoading && !this.review?.can_apply) {
				this.message = _('Review the changes before installing.');
				this.messageBad = true;
				this.draw();
			}
			return;
		}
		if (!(await this.persistProgress(4))) { this.draw(); return; }
		if (this.applying || this.saving) return;
		this.applyResult = null;
		this.results = {};
		this.plan.forEach((p) => { p.running = false; p.result = null; p.progress = null; });
		this.applyConfirmed = true;
		this.applyIds = Array.isArray(this.review.ids) ? this.review.ids.slice() : [];
		this.applying = true;
		this.jobProgress = null;
		this.message = '';
		this.messageBad = false;
		this.focusAlert = false;
		this.draw();
		await this.executePlan(this.plan.slice());
		await this.refreshPermissions(8);
		this.applying = false;
		this.jobProgress = null;
		this.applyResult = this.buildApplyResult();
		if (!this.applyResult.ok) this.focusAlert = true;
		else this.focusHeading = true;
		this.draw();
	},

	async runApply() {
		return this.install();
	},

	async retryReview() {
		if (this.applying || this.saving) return;
		const seq = ++this.stepSeq;
		this.message = '';
		this.messageBad = false;
		this.blockedReason = '';
		this.reviewError = null;
		this.applyResult = null;
		this.results = {};
		await this.refreshInventory();
		if (seq !== this.stepSeq || this.applying) return;
		await this.loadReview();
		if (seq !== this.stepSeq || this.applying) return;
		this.focusHeading = true;
		this.draw();
	},

	async retryInstall() {
		return this.retryReview();
	},

	async retryFailed() {
		if (this.applying || this.saving || this.readOnly) return;
		const failedKeys = this.plan.filter((it) => this.results?.[it.key] &&
			((!this.results[it.key].ok && !this.results[it.key].skipped) || this.results[it.key].noConsumer))
			.map((it) => it.key);
		if (!failedKeys.length) return;
		const items = this.plan.filter((it) => failedKeys.includes(it.key));
		this.applying = true;
		this.applyResult = null;
		this.message = '';
		this.messageBad = false;
		this.focusAlert = false;
		for (const it of items) {
			this.results[it.key] = null;
			it.result = null;
			it.running = false;
			it.progress = null;
		}
		this.draw();
		await this.refreshInventory(5);
		await this.executePlan(items);
		await this.refreshPermissions(8);
		this.applying = false;
		this.jobProgress = null;
		this.applyResult = this.buildApplyResult();
		if (!this.applyResult.ok) this.focusAlert = true;
		else this.focusHeading = true;
		this.draw();
	},

	async finish() {
		if (this.applying || this.saving) return;
		if (!(await this.saveOnboarding({ state: 'complete' }))) { this.draw(); return; }
		if (this.applying) return;
		this.completed = true;
		this.focusHeading = true;
		this.draw();
		if (typeof location != 'undefined') location.href = L.url('admin/dashboard');
	},

	/* ---------- rendering helpers ---------- */

	infoRow(title, detail, status, tone) {
		return E('div', { class: 'u-wiz-rrow' }, [
			E('div', { class: 'u-wiz-rhead' }, [
				E('strong', {}, [ title ]),
				status ? E('span', { class: `u-chip ${tone || 'off'}` }, [ status ]) : ''
			]),
			detail ? E('div', { class: 'u-wiz-facts' }, [ E('span', {}, [ detail ]) ]) : ''
		]);
	},

	factCard(title, rows) {
		return E('section', { class: 'u-sbox' }, [
			E('div', { class: 'u-sbox-h' }, [ E('span', {}, [ title ]) ]),
			E('div', { class: 'u-sbox-b' }, [ E('div', { class: 'u-sbox-inner' }, rows) ])
		]);
	},

	notice(content, warn) {
		return E('div', { class: `u-sinfo${warn ? ' warn' : ''}`, role: warn ? 'alert' : null, tabindex: warn ? '-1' : null }, [ E('span', {}, [ content ]) ]);
	},

	link(label, path) {
		const raw = String(path || '');
		const cut = raw.indexOf('#');
		const base = cut >= 0 ? raw.slice(0, cut) : raw;
		const frag = cut >= 0 ? raw.slice(cut) : '';
		return E('a', { class: 'u-link', href: L.url(base) + frag }, [ label ]);
	},

	actionBar(buttons, note) {
		const msg = this.message ? E('span', { class: `u-ebar-msg ${this.messageBad ? 'u-bad' : ''}`, role: 'status' }, [ this.message ]) : '';
		return E('div', { class: 'u-wiz-actions button-row' }, [
			msg,
			note ? E('span', { class: 'u-muted' }, [ note ]) : '',
			...(buttons || [])
		]);
	},

	button(label, click, primary, disabled) {
		return E('button', { type: 'button', class: `btn${primary ? ' cbi-button-positive' : ''}`,
			disabled: disabled || this.applying || this.saving ? '' : null, click: click }, [ label ]);
	},

	/* ---------- draw ---------- */

	draw() {
		if (!this.root) return;
		if (this.readOnly) { this.root.replaceChildren(this.readOnlyPage()); this.restoreFocus(); return; }
		if (this.skipped) { this.root.replaceChildren(this.skippedPage()); this.restoreFocus(); return; }
		const steps = this.visibleSteps();
		if (!steps.includes(this.step)) this.step = 1;
		const index = steps.indexOf(this.step);
		const side = E('div', { class: 'u-wiz-side' }, [
			E('div', { class: 'u-wiz-brand' }, [ 'EasyWRT' ]),
			this.step < 7 && this.state !== 'complete' ? E('button', { type: 'button', class: 'u-link u-wiz-skip', disabled: this.applying || this.saving ? '' : null,
				click: () => { if (!this.applying && !this.saving) this.skip(); } }, [ _('Skip setup') ]) : '',
			E('ol', { class: 'u-wiz-steps', 'aria-label': _('Setup steps') }, steps.map((n, i) => {
				const done = i < index;
				const cur = n === this.step;
				return E('li', { class: `${done ? 'done' : ''} ${cur ? 'cur' : ''}` }, [
					E('button', { type: 'button', disabled: !done || this.applying || this.saving ? '' : null, 'aria-current': cur ? 'step' : null,
						click: done && !this.applying && !this.saving ? () => this.showStep(n) : null }, [
						E('span', { class: 'u-wiz-dot' }, [ done ? data.icon('check') : String(i + 1) ]),
						E('span', {}, [ STEP_TITLES[n] ])
					])
				]);
			})),
			E('p', { class: 'u-muted' }, [ _('Network setup and plugins can be changed later in Settings.') ])
		]);

		const progress = E('div', { class: 'u-wiz-prog' }, [
			E('span', {}, [ _('Step %d of %d').format(index + 1, steps.length) ]),
			E('div', { class: 'u-wiz-bar', 'aria-hidden': 'true' }, [ E('i', { style: `width:${Math.round((index + 1) * 100 / steps.length)}%` }) ]),
			this.step < 7 && this.state !== 'complete' ? E('button', { type: 'button', class: 'u-link u-wiz-skip-sm', disabled: this.applying || this.saving ? '' : null,
				click: () => { if (!this.applying && !this.saving) this.skip(); } }, [ _('Skip setup') ]) : ''
		]);

		const content = this.stepContent();
		const main = E('div', { class: 'u-wiz-main' }, [
			E('style', {}, [ MOBILE_STEPS_CSS ]),
			progress,
			E('div', { class: 'u-wiz-head' }, [
				E('h2', { tabindex: '-1' }, [ content.title ]),
				content.subtitle ? E('p', {}, [ content.subtitle ]) : ''
			]),
			E('div', { class: 'u-wiz-body' }, content.body),
			content.actions || ''
		]);

		this.root.replaceChildren(E('div', { class: 'u-wiz' }, [ side, main ]));
		this.restoreFocus();
	},

	restoreFocus() {
		if (!this.root) return;
		const alert = this.focusAlert, heading = this.focusHeading;
		if (!alert && !heading) return;
		const attempt = () => {
			if (!this.root) return false;
			const target = alert
				? this.root.querySelector('[role="alert"]')
				: this.root.querySelector('.u-wiz-head h2, .u-wiz-ready h2');
			if (!target) return false;
			target.focus();
			if (typeof document == 'undefined' || document.activeElement !== target) return false;
			if (alert) { this.focusAlert = false; this.focusHeading = false; }
			else this.focusHeading = false;
			return true;
		};
		if (attempt()) return;
		const retry = () => { if (!attempt()) setTimeout(attempt, 0); };
		if (typeof requestAnimationFrame == 'function') requestAnimationFrame(retry);
		else if (typeof window != 'undefined' && typeof window.requestAnimationFrame == 'function') window.requestAnimationFrame(retry);
		else Promise.resolve().then(retry);
	},

	readOnlyPage() {
		return E('div', { class: 'u-wiz-ready' }, [
			E('h2', { tabindex: '-1' }, [ _('Guided setup') ]),
			this.permissionNotice ? this.notice(this.permissionNotice, true) : '',
			E('p', { class: 'u-muted' }, [ _('Changing setup requires administrator write access. Ask an administrator to finish or skip setup.') ]),
			E('div', { class: 'u-sact' }, [ this.link(_('Open dashboard'), 'admin/dashboard') ])
		]);
	},

	skippedPage() {
		return E('div', { class: 'u-wiz-ready' }, [
			E('h2', { tabindex: '-1' }, [ _('Setup skipped') ]),
			E('p', { class: 'u-muted' }, [ _('EasyWRT is ready to use. You can open Guided setup again from Settings → Management.') ]),
			E('div', { class: 'u-sact' }, [ this.link(_('Open dashboard'), 'admin/dashboard') ])
		]);
	},

	stepContent() {
		switch (this.step) {
			case 1: return this.connectionStep();
			case 2: return this.modeStep();
			case 3: return this.pluginsStep();
			case 4: return this.reviewStep();
			case 5: return this.wifiStep();
			case 6: return this.apsStep();
			default: return this.finishStep();
		}
	},

	/* 1 · Connection and basics */
	connectionStep() {
		const conn = this.connection();
		const sys = sections('system', 'system')[0] || {};
		const unknown = this.snapUnknown;
		const rows = [
			this.infoRow(_('Internet connection'),
				unknown ? _('Could not check the Internet connection.') : (conn.connected ? conn.detail : _('Not online')),
				unknown || conn.connected ? '' : _('Not online'), 'bad')
		];
		if (!unknown && !conn.connected && conn.wans.length) {
			conn.wans.forEach((w) => {
				const name = text(w['.name'], text(w.interface, text(w.name, _('WAN'))));
				const proto = text(w.proto, '');
				rows.push(this.infoRow(name, _('Configured but not connected%s.').format(proto ? ' (' + proto + ')' : ''),
					_('Not connected'), 'warn'));
			});
		}
		const body = [];
		const noPw = typeof document !== 'undefined' && !!document.getElementById('u-nopw');
		if (noPw) body.push(E('p', { class: 'u-muted' }, [
			_('This router has no administrator password yet. Set one so only you can sign in and change settings.')
		]));
		body.push(this.factCard(_('Internet'), rows));
		const draft = this.basicsDraft;
		const bf = new set.Form(() => { bf.validate(); });
		bf.head(_('This router'));
		bf.input('hostname', _('Router name'), draft ? draft.hostname : (sys.hostname || ''), {
			validate: (v) => set.vHost(v)
		});
		const zones = this.zones || {};
		const currentZone = sys.zonename || 'UTC';
		const zn = Object.keys(zones).sort();
		if (!zn.includes(currentZone)) zn.unshift(currentZone);
		bf.select('zonename', _('Time zone'), draft ? draft.zonename : currentZone,
			zn.map((z) => [ z, z.replace(/_/g, ' ') ]));
		this.basicsForm = bf;
		const pf = new set.Form(() => { pf.validate(); });
		pf.input('pw', _('New password'), '', {
			password: true, trim: false,
			help: _('At least %d characters.').format(set.ADMIN_PW_MIN) +
				(noPw ? '' : _(' Leave both fields empty to keep the current password.')),
			validate: (v, a) => (!v && !a.pw2) ? null : set.vAdminPw(v)
		});
		pf.input('pw2', _('Confirm password'), '', {
			password: true, trim: false,
			validate: (v, a) => (!v && !a.pw) ? null : (v === a.pw ? null : _('The passwords do not match.'))
		});
		this.pwForm = pf;
		body.push(bf.node);
		body.push(E('div', { class: 'u-fhead' }, [ _('Administrator password') ]));
		body.push(pf.node);
		if (!unknown && !conn.connected) body.push(this.notice(_('The router is not online. Plugins that need OpenWrt packages will be skipped for now; you can install them later in Settings → Management.'), false));
		else if (this.isOffline()) body.push(this.notice(_('The router is marked offline. Plugins that need OpenWrt packages will be skipped for now; you can install them later in Settings → Management.'), false));
		body.push(E('p', {}, [ this.link(_('Change internet settings'), 'admin/settings/internet') ]));
		return {
			title: _('Welcome to Guided setup'),
			subtitle: _('Set up EasyWRT on this router. Check what EasyWRT found on %s. Nothing has been changed yet.').format(this.board?.model || this.board?.hostname || _('this router')),
			body,
			actions: this.actionBar([ this.button(_('Get started'), () => this.start(), true) ])
		};
	},

	/* 2 · How this router is used */
	modeStep() {
		const rstate = this.radioState();
		const recommended = rstate === 'present' ? 'single' : 'router';
		const singleDisabled = rstate !== 'present';
		const options = [
			{ value: 'single', title: _('Single AP'), desc: _('This router provides Wi-Fi for your home. Adds Wi-Fi settings.'),
				disabled: singleDisabled, tag: rstate === 'present' ? (this.mode === 'single' ? _('Recommended for this router') : _('Hardware default')) : (rstate === 'none' ? _('No local Wi-Fi radios were found') : _('Wi-Fi hardware could not be checked')) },
			{ value: 'multiap', title: _('Multi AP'), desc: _('This router plus other access points. Adds Wi-Fi settings and a page to pair and manage them.'),
				disabled: false, tag: rstate === 'none' ? _('Controller only; local Wi-Fi controls stay hidden') : '' },
			{ value: 'router', title: _('Router only'), desc: _('No Wi-Fi settings. For a wired router, or when another device runs your Wi-Fi.'),
				disabled: false, tag: recommended === 'router' ? _('Recommended for this router') : '' }
		];
		if (![ 'single', 'multiap', 'router' ].includes(this.mode) || (this.mode === 'single' && singleDisabled))
			this.mode = recommended;
		const cards = E('div', { class: 'u-cards', role: 'radiogroup', 'aria-label': _('How will you use this router?'), style: 'grid-template-columns:minmax(0,1fr)' },
			options.map((o) => {
				const input = E('input', { type: 'radio', name: 'onboarding-mode', value: o.value,
					checked: this.mode === o.value ? '' : null, disabled: o.disabled ? '' : null,
					change: () => { if (!o.disabled) {
						this.mode = o.value;
						if (this.mode === 'router') {
							this.addons = this.addons.filter((id) => id !== 'usteer' && id !== 'chanai');
						}
						this.review = null;
						this.reviewSeq = (this.reviewSeq || 0) + 1;
					} } });
				return E('label', { class: `u-card${o.disabled ? ' u-fdis' : ''}` }, [ input,
					E('span', { class: 'u-card-txt' }, [
						E('strong', {}, [ o.title ]),
						o.tag ? E('span', {}, [ o.tag ]) : '',
						E('span', {}, [ o.desc ])
					]),
					E('span', { class: 'u-card-tick' }, [ data.icon('check') ])
				]);
			}));
		let banner = '';
		if (rstate === 'none') banner = this.notice(_('No local Wi-Fi radios were found on this router. This changes which tools appear in the panel, not your network.'), false);
		else if (rstate === 'unknown') banner = this.notice(_('Wi-Fi hardware could not be checked on this router. Router only is available; reload the page to check again before adding Wi-Fi controls.'), true);
		return {
			title: _('How will you use this router?'),
			subtitle: _('This changes which tools appear in the panel. Your Wi-Fi and network settings stay as they are.'),
			body: [ banner, cards ],
			actions: this.actionBar([
				this.button(_('Back'), () => this.back()),
				this.button(_('Continue'), () => this.advance(), true)
			])
		};
	},

	/* 3 · Plugins */
	pluginsStep() {
		const caps = this.caps();
		const offline = this.isOffline();
		const installOff = !this.inv || (!offline && caps.install !== true);
		const lowStorage = caps.writable === false || (caps.free_kb != null && caps.free_kb <= 0) || (caps.tmp_kb != null && caps.tmp_kb <= 0);
		const banner = !this.inv
			? this.notice(_('Plugin availability could not be checked. You can continue without adding plugins.'), true)
			: offline
				? this.notice(_('The router is offline. Plugins that need OpenWrt packages can\'t download them right now; those packages will be skipped and can be installed later in Settings → Management.'), true)
				: lowStorage
					? this.notice(caps.writable === false ? _('Router storage is not writable. New plugins can\'t be installed right now. Setup won\'t delete your files.')
						: _('There isn\'t enough free storage to install new plugins. Free space first; setup won\'t delete your files.'), true)
					: installOff
						? this.notice(text(caps.reason, _('Package installation isn\'t available right now. You can continue with what is already installed.')), true)
						: '';
		const packages = (this.inv?.packages || []).filter((p) => p && p.id && !this.requiredIds().includes(p.id) &&
			p.id !== 'wifi' && p.id !== 'multiap');
		const rows = packages.map((p) => {
			const info = this.addonInfo(p.id);
			if (!info) return '';
			const checked = info.installed || (!info.broken && this.addons.includes(p.id));
			const notes = [];
			/* the state label next to the name already says Installed / Needs repair */
			if (info.installed) { /* nothing more to say */ }
			else if (info.broken) { if (info.reason) notes.push(plainText(info.reason)); }
			else {
				if (info.disabled && info.reason) notes.push(plainText(info.reason));
				if (p.id === 'cloud' && this.addons.includes('storage') && !this.isInstalled('storage'))
					notes.push(this.autoAdded.has('storage') ? _('Storage & Cloud is added automatically because Cloud History needs it.') : _('Requires Storage & Cloud.'));
				if (p.id === 'storage' && this.addons.includes('cloud') && !this.isInstalled('storage'))
					notes.push(_('Added because Cloud History needs it.'));
				if (info.deps.includes('wifi') && this.mode !== 'router' && !this.isInstalled('wifi') && this.requiredIds().includes('wifi'))
					notes.push(_('Wi-Fi is installed with this setup.'));
				if (info.feature && !info.disabled && !info.broken) {
					if (offline) notes.push(_('OpenWrt packages will be skipped while offline. You can install them later in Settings → Management.'));
					else if (Array.isArray(info.missing) && info.missing.length) notes.push(_('OpenWrt packages will be downloaded: %s.').format(plainText(info.missing.join(', '))));
					else if (info.missing == null) notes.push(_('OpenWrt packages will be downloaded when this is installed.'));
				}
			}
			const input = info.installed || info.broken ? null : E('input', { type: 'checkbox', checked: checked ? '' : null,
				disabled: info.locked || (info.disabled && !checked) ? '' : null,
				change: (ev) => {
					const on = ev.currentTarget.checked;
					if (!on && info.locked) { ev.currentTarget.checked = true; return; }
					if (on && info.disabled) { ev.currentTarget.checked = false; return; }
					this.syncAddonSelection(p.id, on);
					this.review = null;
					this.reviewSeq = (this.reviewSeq || 0) + 1;
					this.draw();
				} });
			const state = info.installed ? E('span', { class: 'u-wiz-pstate' }, [ _('Installed') ])
				: info.broken ? E('span', { class: 'u-wiz-pstate' }, [ _('Needs repair') ]) : '';
			return E('label', { class: `u-wiz-plugin${info.disabled || info.locked || info.broken ? ' is-off' : ''}` }, [
				input || E('span', { class: 'u-wiz-pdot', 'aria-hidden': 'true' }, [ '·' ]),
				/* LuCI's E() does not flatten nested arrays */
				E('div', {}, [
					E('div', { class: 'u-wiz-phead' }, [ E('strong', {}, [ plainText(info.name) ]), state ]),
					E('p', {}, [ plainText(info.summary) ])
				].concat(notes.filter(Boolean).map((n) => E('p', { class: 'u-wiz-pnote' }, [ n ]))))
			]);
		}).filter(Boolean);
		const list = rows.length ? E('div', { class: 'u-wiz-plugins' }, rows)
			: E('p', { class: 'u-muted' }, [ _('No optional plugins are available to choose.') ]);
		const deps = this.missingDeps();
		const depList = deps.length ? [
			E('div', { class: 'u-fhead' }, [ _('Missing OpenWrt packages') ]),
			E('p', { class: 'u-muted' }, [ offline
				? _('Some installed plugins are missing OpenWrt packages. They can be installed when the router is online.')
				: _('Some installed plugins are missing OpenWrt packages. Ticked ones are installed after you review them.') ]),
			E('div', { class: 'u-wiz-plugins' }, deps.map((d) => E('label', { class: `u-wiz-plugin${offline ? ' is-off' : ''}` }, [
				E('input', { type: 'checkbox', checked: !offline && !this.skipDeps.has(d.feature) ? '' : null,
					disabled: offline ? '' : null, 'data-feature': d.feature,
					change: (ev) => {
						if (ev.currentTarget.checked) this.skipDeps.delete(d.feature);
						else this.skipDeps.add(d.feature);
						this.review = null;
						this.reviewSeq = (this.reviewSeq || 0) + 1;
						this.draw();
					} }),
				E('div', {}, [
					E('div', { class: 'u-wiz-phead' }, [ E('strong', {}, [ FEATURE_TITLE[d.feature] || d.feature ]) ]),
					E('p', {}, [ _('Needed by %s: %s.').format(d.ids.map((id) => this.pkg(id)?.name || id).join(', '), d.packages.join(', ')) ])
				])
			])))
		] : [];
		const required = this.requiredIds();
		const requiredText = required.length
			? _('Required for %s: %s.').format(MODE_TITLE[this.mode] || _('setup'), required.map((id) => packageName(id)).join(', ')) : '';
		const summary = this.addons.length
			? _('%d optional add-on%s selected.').format(this.addons.length, this.addons.length === 1 ? '' : 's')
			: _('No optional add-ons selected.');
		const free = caps.free_kb != null ? _('Free storage: %s.').format(kbText(caps.free_kb)) : '';
		const actions = [ this.button(_('Back'), () => this.back()) ];
		if (offline || !this.inv) actions.push(this.button(_('Try again'), async () => {
			await this.refreshInventory();
			try {
				if (typeof data.load == 'function') {
					this.snap = await data.load(false, { bandwidth: false });
					this.snapUnknown = !this.snap;
				}
			} catch (e) { this.snap = null; this.snapUnknown = true; }
			this.draw();
		}));
		actions.push(this.button(_('Continue'), () => this.advance(), true));
		return {
			title: _('Choose plugins'),
			subtitle: _('All plugins are optional. Pick only what you need now; you can add or remove them later in Settings → Add-ons.'),
			body: [ banner, list ].concat(depList, [
				E('p', { class: 'u-muted' }, [ [ summary, requiredText, free ].filter(Boolean).join(' ') ])
			]),
			actions: this.actionBar(actions)
		};
	},

	/* 4 · Review and install */
	reviewStep() {
		const loading = this.reviewLoading && !this.review;
		const applied = this.applyResult;
		const body = [];
		if (this.applying) body.push(this.notice(_('Installing. This can take a few minutes.'), false));
		else if (loading) body.push(this.notice(_('Checking what will change…'), false));
		if (this.reviewError) body.push(this.notice(this.reviewError, true));
		const blockers = this.review?.blockers || [];
		const warnings = this.review?.warnings || [];
		const blockerText = plainText(blockers.length ? blockers.join(' ') : (!this.review?.can_apply && !this.reviewError && !loading && this.review?.reason ? this.review.reason : ''));
		if (blockerText) body.push(this.notice(blockerText, true));
		const required = this.requiredIds();
		const requiredText = required.length
			? _('Required for %s: %s.').format(MODE_TITLE[this.mode] || _('setup'), required.map((id) => packageName(id)).join(', ')) : '';
		const summary = this.addons.length
			? _('%d optional add-on%s selected.').format(this.addons.length, this.addons.length === 1 ? '' : 's')
			: _('No optional add-ons selected.');
		body.push(E('p', { class: 'u-muted' }, [ [ summary, requiredText ].filter(Boolean).join(' ') ]));
		warnings.forEach((w) => body.push(this.notice(plainText(w), true)));
		if (applied && !applied.ok) {
			body.push(this.notice(plainText(text(applied.reason, _('Some items could not be installed.'))), true));
			(applied.warnings || []).forEach((w) => body.push(this.notice(plainText(w), true)));
		} else if (applied && applied.ok) {
			body.push(this.notice(plainText(text(applied.reason, _('Installation finished.'))), false));
			(applied.warnings || []).forEach((w) => body.push(this.notice(plainText(w), true)));
		}
		if (applied) {
			const rows = applied.items.map((it) => {
				const status = it.status === 'ok' ? (it.kind === 'addon' ? _('Installed') : _('Done'))
					: it.status === 'skipped' ? _('Skipped')
						: it.status === 'failed' ? _('Failed') : _('Waiting');
				const detail = plainText([ it.detail, it.reason ].filter(Boolean).join(' · '));
				const tone = it.status === 'ok' ? 'ok' : it.status === 'failed' ? 'bad' : it.status === 'skipped' ? 'warn' : 'off';
				return this.infoRow(plainText(it.name), detail, status, tone);
			});
			body.push(this.factCard(_('Installation results'), rows.length ? rows : [ E('p', { class: 'u-muted' }, [ _('Nothing to install.') ]) ]));
		} else if (!loading && !this.reviewError && this.review) {
			const items = this.review.items || [];
			const planRows = items.length ? items.map((it) => {
				const p = this.pkg(it.id);
				const broken = this.isBroken(it.id);
				const installed = this.isInstalled(it.id);
				const state = broken ? _('Needs repair')
					: it.action === 'remove' ? _('Will be removed')
						: it.action === 'keep' ? _('Kept')
							: it.action === 'unavailable' ? _('Unavailable')
								: installed ? _('Already installed') : _('Will be installed');
				const detail = plainText(it.reason || p?.reason || p?.summary || '');
				const tone = broken || it.action === 'unavailable' ? 'bad'
					: it.action === 'remove' ? 'warn'
						: installed || it.action === 'keep' ? 'ok' : 'info';
				return this.infoRow(packageLabel(it.id, p, it), detail, state, tone);
			}) : [];
			const featureRows = (this.review.featurePlans || []).map((fp) => {
				const status = fp.skippedOffline ? _('Will be skipped') : fp.canApply ? _('Will be downloaded') : _('Unavailable');
				const detail = plainText([ fp.packages?.length ? _('Packages: %s').format(fp.packages.join(', ')) : '', fp.reason || '' ].filter(Boolean).join(' · '));
				return this.infoRow(fp.name, detail, status, fp.skippedOffline ? 'warn' : fp.canApply ? 'info' : 'bad');
			});
			if (planRows.length || featureRows.length) {
				if (planRows.length) body.push(this.factCard(this.review.operation === 'mode' ? _('Mode and plugins') : _('Plugins'), planRows));
				if (featureRows.length) body.push(this.factCard(_('OpenWrt packages'), featureRows));
			} else if (this.plan.length) {
				const planRows = this.plan.map((it) => this.infoRow(plainText(it.name),
					plainText(it.detail || ''), it.kind === 'addon' ? _('Will be installed') : _('Will be changed'), 'info'));
				body.push(this.factCard(this.review.operation === 'mode' ? _('Mode and plugins') : _('Plugins'), planRows));
			} else {
				body.push(E('p', { class: 'u-muted' }, [ _('Nothing new needs to be installed for this choice.') ]));
			}
		}
		const loadingNow = this.reviewLoading && !this.review;
		const canApply = !loadingNow && !this.reviewError && !!this.review?.can_apply && this.plan.length > 0;
		const removeCount = (Array.isArray(this.review?.remove_ids) && this.review.remove_ids.length)
			? this.review.remove_ids.length : (this.review?.items || []).filter((it) => it.action === 'remove').length;
		const addonCount = this.plan.filter((it) => it.kind === 'addon').length;
		const featureCount = this.plan.filter((it) => it.kind === 'feature' && !it.skippedOffline).length;
		const modeCount = this.plan.some((it) => it.kind === 'mode') ? 1 : 0;
		const installCount = addonCount + featureCount + (removeCount ? 0 : modeCount);
		const label = removeCount && !installCount
			? (removeCount === 1 ? _('Remove 1 item') : _('Remove %d items').format(removeCount))
			: removeCount ? _('Apply %d changes').format(removeCount + installCount)
				: installCount === 1 ? _('Install 1 item') : _('Install %d items').format(installCount || this.plan.length);
		const actions = [];
		if (this.step > 1) actions.push(this.button(_('Back'), () => this.back(), false, this.applying));
		if (this.reviewError) actions.push(this.button(_('Try again'), () => this.retryReview(), false, this.applying || loadingNow));
		else if (!applied && !this.review?.can_apply && this.review && !loadingNow)
			actions.push(this.button(_('Retry'), () => this.retryReview(), false, this.applying || loadingNow));
		if (applied) {
			if (applied.failed?.length)
				actions.push(this.button(_('Retry'), () => this.retryFailed(), false, this.applying));
			actions.push(this.button(_('Continue'), () => this.advance(), true, this.applying));
		} else if (canApply) {
			actions.push(this.button(label, () => this.install(), true, this.applying || loadingNow));
		} else {
			actions.push(this.button(_('Continue'), () => this.advance(), true, this.applying || loadingNow));
		}
		let title = _('Review and install');
		if (applied && !applied.ok) title = applied.partial ? _('Installation finished with a problem') : _('Installation failed');
		else if (applied) title = _('Installation finished');
		return {
			title,
			subtitle: applied && !applied.ok
				? _('Some items were not installed. Retry them or continue.')
				: applied || this.applying ? ''
					: _('Check what will change. Nothing is installed or changed until you confirm.'),
			body,
			actions: this.actionBar(actions)
		};
	},

	/* 5 · Configure Wi-Fi */
	wifiStep() {
		const devices = this.wifiDevices();
		const ifaces = this.wifiIfaces();
		const countries = [ ...new Set(devices.map((d) => d.country).filter(Boolean)) ];
		const rows = [];
		rows.push(this.infoRow(_('Country or region'), countries.length ? countries.join(', ') : _('Not set')));
		ifaces.forEach((i) => {
			const dev = devices.find((d) => d['.name'] === i.device);
			const band = bandLabel(dev) || i.device || _('Radio');
			const channel = dev?.channel ? _('Channel %s').format(dev.channel) : _('Channel auto');
			rows.push(this.infoRow(band, [ text(i.ssid, _('Hidden or not set')), encLabel(i.encryption), channel ].join(' · ')));
		});
		if (!ifaces.length) rows.push(this.infoRow(_('Wi-Fi networks'), _('No wireless networks are configured yet.')));
		return {
			title: _('Configure Wi-Fi'),
			subtitle: _('Wi-Fi controls are installed. Keep your current Wi-Fi, or make changes now.'),
			body: [
				this.factCard(_('Current Wi-Fi'), rows),
				this.routeUsable(this.pkg('wifi')?.route) ? E('p', {}, [ this.link(_('Edit Wi-Fi'), this.pkg('wifi').route) ]) : this.notice(_('The Wi-Fi editor is not available on this router right now.'), true),
				this.notice(_('Passwords stay as they are and are never shown here. Editing opens the existing Wi-Fi editor; changes there apply only after you confirm them.'), false),
				E('p', { class: 'u-muted' }, [ _('You can change Wi-Fi later in Settings.') ])
			],
			actions: this.actionBar([
				this.button(_('Back'), () => this.back()),
				this.button(_('Keep current Wi-Fi'), () => this.advance(), true)
			])
		};
	},

	/* 6 · Connect APs */
	apsStep() {
		return {
			title: _('Connect access points'),
			subtitle: _('Pair compatible access points on this network. Pairing is optional; you can add them later in Access Points.'),
			body: [
				this.factCard(_('Pairing'), [
					this.infoRow(_('Access Points'), _('Open the existing Access Points page to discover, verify and pair devices. No profiles are sent until you approve a preview.'))
				]),
				this.routeUsable(this.pkg('multiap')?.route) ? E('p', {}, [ this.link(_('Open Access Points'), this.pkg('multiap').route) ]) : this.notice(_('The Access Points page is not available on this router right now.'), true),
				E('p', { class: 'u-muted' }, [ _('You can finish setup with no access points paired.') ])
			],
			actions: this.actionBar([
				this.button(_('Back'), () => this.back()),
				this.button(_('Skip for now'), () => this.advance(), true)
			])
		};
	},

	/* 7 · Done */
	finishStep() {
		const body = [];
		const rows = [];
		if (this.applyResult?.items?.length) {
			this.applyResult.items.forEach((it) => {
				const status = it.status === 'ok' ? (it.kind === 'addon' ? _('Installed') : _('Done'))
					: it.status === 'skipped' ? _('Skipped')
						: it.status === 'failed' ? _('Failed') : _('Not installed');
				const detail = plainText([ it.detail, it.reason ].filter(Boolean).join(' · '));
				rows.push(this.infoRow(plainText(it.name), detail, status,
					it.status === 'ok' ? 'ok' : it.status === 'failed' ? 'bad' : it.status === 'skipped' ? 'warn' : 'off'));
			});
		} else {
			if (this.mode) rows.push(this.infoRow(_('Router mode'), MODE_TITLE[this.mode] || _('Router only'), _('Selected'), 'ok'));
			this.selectedIds().forEach((id) => {
				const p = this.pkg(id);
				if (!p) return;
				const installed = this.isInstalled(id);
				rows.push(this.infoRow(plainText(p.name || id), plainText(p.summary || ''), installed ? _('Installed') : _('Not installed'), installed ? 'ok' : 'off'));
			});
		}
		if (!rows.length) rows.push(this.infoRow(_('Plugins'), _('No plugins were selected.')));
		if (this.applyResult && !this.applyResult.ok) {
			body.push(this.notice(text(this.applyResult.reason, _('Some items were not installed.')), true));
		} else if (this.blockedReason) {
			body.push(this.notice(_('Nothing was installed: %s').format(this.blockedReason), true));
		} else if (this.applyResult && this.applyResult.skipped?.length) {
			body.push(this.notice(_('Some items were skipped and can be installed later in Settings → Management.'), false));
		}
		body.push(this.factCard(_('Summary'), rows));
		const links = [];
		[ 'adguard', 'usteer' ].forEach((id) => {
			const p = this.pkg(id);
			if (this.isInstalled(id) && this.routeUsable(p?.route)) {
				const label = id === 'adguard' ? _('Open AdGuard Home') : _('Open uSteer');
				links.push(E('p', {}, [ this.link(label, p.route) ]));
			}
		});
		const ap = this.pkg('multiap');
		if (this.isInstalled('multiap') && this.routeUsable(ap?.route))
			links.push(E('p', {}, [ this.link(_('Open Access Points'), ap.route) ]));
		if (links.length) body.push(this.factCard(_('Open now'), links));
		body.push(E('p', {}, [ this.link(_('Open Add-ons'), 'admin/settings/addons'), ' · ',
			E('span', { class: 'u-muted' }, [ _('Add or remove plugins later in Settings → Add-ons.') ]) ]));
		body.push(E('p', { class: 'u-muted' }, [ this.completed ? _('Setup is complete. You can reopen Guided setup from Settings → Management.') : _('Setup is marked complete when you open the dashboard.') ]));
		const actions = this.completed
			? [ this.link(_('Open dashboard'), 'admin/dashboard') ]
			: [ this.button(_('Back'), () => this.back()), this.button(_('Open dashboard'), () => this.finish(), true) ];
		return {
			title: _('Setup is complete'),
			subtitle: _('Selected mode: %s. You can change these choices later in Settings.').format(MODE_TITLE[this.mode] || _('Router only')),
			body,
			actions: this.actionBar(actions)
		};
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});

function boardText(board) {
	const rel = board?.release;
	if (!rel) return '';
	if (typeof rel === 'string') return rel;
	return rel.description || rel.version || '';
}
