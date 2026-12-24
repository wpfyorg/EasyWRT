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
const callApply = rpc.declare({ object: 'easywrt.addons', method: 'apply', params: [ 'ids', 'operation', 'confirm' ] });
const callModeReview = rpc.declare({ object: 'easywrt.addons', method: 'mode_review', params: [ 'mode' ] });
const callModeApply = rpc.declare({ object: 'easywrt.addons', method: 'mode_apply', params: [ 'mode', 'confirm' ] });
const callOnboarding = rpc.declare({ object: 'easywrt.addons', method: 'onboarding' });
const callOnboardingSave = rpc.declare({ object: 'easywrt.addons', method: 'onboarding_save',
	params: [ 'state', 'step', 'mode', 'addons' ] });
const callJobStatus = rpc.declare({ object: 'easywrt.addons', method: 'job_status', params: [ 'id' ] });

const OPTIONAL = [ 'speedtest', 'adguard', 'usteer' ];
const KNOWN = [ 'wifi', 'multiap', 'speedtest', 'adguard', 'usteer' ];
const STEP_TITLES = {
	1: _('Welcome'), 2: _('Network setup'), 3: _('Basic settings'), 4: _('Add-ons'),
	5: _('Review'), 6: _('Install'), 7: _('Configure Wi-Fi'), 8: _('Connect APs'), 9: _('Finish')
};
const MODE_TITLE = { single: _('Single AP'), multiap: _('Multi AP'), router: _('Router only') };
/* The add-on rows reuse the names and wording from the backend inventory. */
const OPTIONAL_INFO = {
	speedtest: { name: _('Speed Test'), summary: _('Run download, upload and latency tests from this router.') },
	adguard: { name: _('AdGuard Home'), summary: _('Block ads and trackers for every device using this router.') },
	usteer: { name: _('uSteer'), summary: _('Steer devices between compatible access points as they move around your home.') }
};
const ENC_LABEL = {
	none: _('Open'), owe: _('Enhanced Open'), psk: _('WPA'), psk2: _('WPA2'), sae: _('WPA3'),
	'sae-mixed': _('WPA2/WPA3'), 'psk-mixed': _('WPA/WPA2')
};

function sections(config, type) {
	try { return uci.sections(config, type) || []; }
	catch (e) { return []; }
}

function text(v, fallback) {
	return v == null || v === '' ? (fallback || '') : String(v);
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
			data.info(),
			data.board(),
			data.radios(),
			data.ifaces(),
			Promise.resolve(callInventory()).catch(() => null),
			Promise.resolve(callOnboarding()).catch(() => null),
			routeWritable([ 'admin', 'settings', 'onboarding' ])
		]);
	},

	render(loaded) {
		const [ , configs, info, board, radios, ifaces, inventory, onboarding, writable ] = loaded || [];
		this.readOnly = writable === false;
		this.configs = configs || [];
		this.info = info || {};
		this.board = board || {};
		this.radios = radios || {};
		this.ifaces = ifaces || [];
		this.inv = inventory || null;
		this.confirmedInstalled = new Set();
		this.onboarding = onboarding && onboarding.state ? onboarding : { state: 'none', step: null, mode: null, addons: [] };
		this.state = this.onboarding.state || 'none';
		this.mode = this.defaultMode();
		this.addons = Array.isArray(this.onboarding.addons) ? this.onboarding.addons.filter((id) => this.optionalIds().includes(id)) : [];
		if (this.mode === 'router') this.addons = this.addons.filter((id) => id !== 'usteer');
		this.addons = this.addons.filter((id) => !this.isBroken(id));
		this.step = this.state === 'in_progress' && this.onboarding.step ? this.onboarding.step : 1;
		if (!this.visibleSteps().includes(this.step)) this.step = 1;
		this.review = null;
		this.reviewError = null;
		this.reviewLoading = false;
		this.applyResult = null;
		this.applyRequested = false;
		this.applyConfirmed = false;
		this.applyIds = [];
		this.reviewOperation = null;
		this.reviewSeq = 0;
		this.invSeq = 0;
		this.stepSeq = 0;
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
		if (this.step === 5 || this.step === 6) this.reviewLoading = true;
		this.draw();
		if (!this.readOnly && (this.step === 5 || this.step === 6)) {
			const seq = this.stepSeq;
			this.loadReview().then(() => {
				if (seq === this.stepSeq && !this.readOnly && (this.step === 5 || this.step === 6)) this.draw();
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
		// A wired router has no wireless config at all; only an unreadable
		// config set is unknown rather than "no radios".
		if (Array.isArray(this.configs) && this.configs.length) return 'none';
		return 'unknown';
	},

	defaultMode() {
		const rstate = this.radioState();
		const draft = this.onboarding.mode;
		if (['single', 'multiap', 'router'].includes(draft) && !(draft === 'single' && rstate !== 'present'))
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
		const ids = OPTIONAL.slice();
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

	visibleSteps() {
		const steps = [ 1, 2, 3, 4, 5, 6 ];
		const wifi = this.pkg('wifi');
		const ap = this.pkg('multiap');
		if (this.mode !== 'router' && this.radioState() === 'present' && this.isInstalled('wifi') && this.routeUsable(wifi?.route)) steps.push(7);
		if (this.mode === 'multiap' && this.isInstalled('multiap') && this.routeUsable(ap?.route)) steps.push(8);
		steps.push(9);
		return steps;
	},

	nextStep(from) {
		const steps = this.visibleSteps();
		return steps.find((n) => n > (from || this.step)) || 9;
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

	persistProgress(step) {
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
		if (!opts?.apply) {
			this.applyConfirmed = false;
			this.applyIds = [];
		}
		if (!(step === 5 || step === 6)) {
			this.reviewSeq = (this.reviewSeq || 0) + 1;
			this.reviewLoading = false;
		}
		this.step = step;
		this.focusHeading = true;
		if ((step === 5 || step === 6) && !opts?.apply) {
			this.review = null;
			this.reviewLoading = true;
			this.draw();
			await this.loadReview();
			if (seq !== this.stepSeq || this.applying) return;
			this.draw();
			return;
		}
		if (opts?.apply && this.review?.can_apply && this.applyConfirmed) { await this.runApply(); return; }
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
		if (this.step === 5) {
			if (this.missingIds().length === 0 && !this.modeChanged()) {
				const next = this.nextStep(6);
				if (!(await this.persistProgress(next))) { this.draw(); return; }
				if (this.applying) return;
				await this.showStep(next);
				return;
			}
			const canApply = !!this.review?.can_apply && !this.reviewLoading && !this.reviewError;
			this.applyRequested = canApply;
			this.applyConfirmed = canApply;
			this.applyIds = canApply ? this.missingIds().slice() : [];
			if (!(await this.persistProgress(6))) {
				this.applyConfirmed = false;
				this.applyIds = [];
				this.draw();
				return;
			}
			if (this.applying) return;
			await this.showStep(6, { apply: canApply });
			return;
		}
		const next = this.nextStep(this.step);
		if (!(await this.persistProgress(next))) { this.draw(); return; }
		if (this.applying) return;
		await this.showStep(next);
	},

	async start() {
		if (this.applying || this.saving) return;
		if (!(await this.persistProgress(2))) { this.draw(); return; }
		if (this.applying) return;
		await this.showStep(2);
	},

	/* ---------- review and install ---------- */

	async loadReview() {
		const seq = (this.reviewSeq = (this.reviewSeq || 0) + 1);
		this.reviewError = null;
		this.reviewLoading = true;
		this.reviewOperation = null;
		const missing = this.missingIds();
		const needsMode = this.modeChanged();
		if (missing.length === 0 && !needsMode) {
			this.review = { ok: true, ids: [], items: [], blockers: [], warnings: [], can_apply: false, reason: null, operation: 'install' };
			this.reviewLoading = false;
			return;
		}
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
				if (addonIds.length) {
					try { addonReview = await callReview(addonIds); }
					catch (e) { addonReview = null; }
					if (seq !== this.reviewSeq) return;
					if (!addonReview || typeof addonReview !== 'object') {
						this.review = null;
						this.reviewError = _('Could not check what will be installed.');
						this.focusAlert = true;
						this.reviewLoading = false;
						return;
					}
				}
				const addonItems = addonReview && Array.isArray(addonReview.items) ? addonReview.items : [];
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
				this.review = {
					ok: modeReview.ok && (!addonReview || addonReview.ok !== false),
					ids: addonIds.slice(),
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
				this.reviewLoading = false;
				return;
			}
			if (this.modeRemovesPackages() || missing.length === 0) {
				this.review = null;
				this.reviewError = noModeRpc ? _('Mode changes are not available on this router.')
					: _('Could not check what will be installed.');
				this.focusAlert = true;
				this.reviewLoading = false;
				return;
			}
		}
		const ids = missing.slice();
		try {
			const r = await callReview(ids);
			if (seq !== this.reviewSeq) return;
			this.review = r && typeof r === 'object' ? r : null;
			if (this.review) this.reviewOperation = this.review.operation || null;
			if (!this.review) this.reviewError = _('Could not check what will be installed.');
		} catch (e) {
			if (seq !== this.reviewSeq) return;
			this.review = null;
			this.reviewError = _('Could not check what will be installed.');
		}
		if (seq !== this.reviewSeq) return;
		if (this.reviewError) this.focusAlert = true;
		this.reviewLoading = false;
	},

	async refreshInventory() {
		const seq = (this.invSeq = (this.invSeq || 0) + 1);
		try {
			const inv = await callInventory();
			if (seq === this.invSeq && inv) this.inv = inv;
		} catch (e) {}
	},

	async pollJob(id, onProgress) {
		if (typeof callJobStatus !== 'function')
			return { ok: false, error: 'unavailable', reason: _('The router cannot report progress for this installation.') };
		const deadline = Date.now() + (this.jobTimeoutMs ?? 120000);
		for (;;) {
			let raw;
			try { raw = await callJobStatus(id); }
			catch (e) { return { ok: false, error: 'status', reason: _('Could not check the installation progress. Check the router connection.') }; }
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
			if (Date.now() >= deadline)
				return { ok: false, error: 'timeout', reason: _('The installation is still running. Reload this page to check the result.') };
			await new Promise((resolve) => setTimeout(resolve, this.jobPollMs ?? 1000));
		}
	},

	async refreshPermissions() {
		try { if (typeof ui != 'undefined' && ui.menu && typeof ui.menu.flushCache === 'function') ui.menu.flushCache(); } catch (e) {}
		if (typeof ui == 'undefined' || !ui.menu || typeof ui.menu.load != 'function') return true;
		let tree = null;
		try { tree = await ui.menu.load(); } catch (e) { tree = null; }
		if (!tree) return false;
		const nodeAt = (path) => path.reduce((n, k) => n?.children?.[k], tree);
		const onboarding = nodeAt([ 'admin', 'settings', 'onboarding' ]);
		if (!onboarding || onboarding.satisfied === false || onboarding.readonly === true) {
			this.readOnly = true;
			this.permissionNotice = _('Changing setup requires administrator write access. Ask an administrator to finish or skip setup.');
			return false;
		}
		const unavailable = new Set();
		for (const p of (this.inv?.packages || [])) {
			if (!p || !this.isInstalled(p.id) || !p.route) continue;
			const path = String(p.route).split('#')[0].split('/').filter(Boolean);
			const node = nodeAt(path);
			if (!node || node.satisfied === false)
				unavailable.add(p.route);
		}
		this.unavailableRoutes = unavailable;
		return true;
	},

	async runApply() {
		if (this.applying || this.saving || this.readOnly) return;
		if (!this.applyConfirmed) {
			this.message = _('Review the changes and confirm before installing.');
			this.messageBad = true;
			this.draw();
			return;
		}
		const modeOp = this.reviewOperation === 'mode';
		if (!this.review?.can_apply || !Array.isArray(this.applyIds) || (!this.applyIds.length && !modeOp)) {
			this.applyConfirmed = false;
			this.message = _('Review the changes and confirm before installing.');
			this.messageBad = true;
			this.draw();
			return;
		}
		const ids = this.applyIds.slice();
		const operation = this.reviewOperation || 'install';
		const pkgIds = modeOp ? ids.filter((id) => id !== 'wifi' && id !== 'multiap') : ids;
		this.applying = true;
		this.applyConfirmed = false;
		this.applyIds = [];
		this.applyResult = null;
		this.jobProgress = null;
		this.message = '';
		this.draw();
		const installed = [];
		const warnings = [];
		let failed = null;
		let modeSucceeded = false;
		let successReason = '';
		let called = 0;
		if (modeOp) {
			called++;
			let r;
			try {
				r = await callModeApply(this.mode, true);
				if (isAcceptedJob(r)) {
					this.jobProgress = jobProgress(r.job);
					this.draw();
					r = await this.pollJob(text(r.job.id), (job) => {
						this.jobProgress = jobProgress(job);
						this.draw();
					});
				}
			} catch (e) {
				r = { ok: false, error: 'mode_failed', reason: e?.message || _('The mode change did not start.') };
			}
			if (!r || typeof r !== 'object') r = { ok: false, error: 'mode_failed', reason: _('The mode change did not start.') };
			this.jobProgress = null;
			await this.refreshInventory();
			if (r.ok !== true) {
				failed = { id: 'mode', index: -1, result: r };
			} else if (this.installedMode() && this.installedMode() !== this.mode) {
				failed = { id: 'mode', index: -1, result: { ok: false, error: 'postcondition_failed',
					reason: _('The router did not switch to %s.').format(MODE_TITLE[this.mode] || _('the selected mode')) } };
			} else {
				modeSucceeded = true;
				if (typeof r.reason === 'string' && r.reason) successReason = r.reason;
				if (Array.isArray(r.warnings)) warnings.push(...r.warnings);
			}
		}
		for (let i = 0; !failed && i < pkgIds.length; i++) {
			const id = pkgIds[i];
			if (this.isInstalled(id)) { installed.push(id); continue; }
			called++;
			let r;
			try {
				r = await callApply([ id ], modeOp ? 'install' : operation, true);
				if (isAcceptedJob(r)) {
					this.jobProgress = jobProgress(r.job);
					this.draw();
					r = await this.pollJob(text(r.job.id), (job) => {
						this.jobProgress = jobProgress(job);
						this.draw();
					});
				}
			} catch (e) {
				r = { ok: false, error: 'install_failed', reason: e?.message || _('The installation did not start.') };
			}
			if (!r || typeof r !== 'object') r = { ok: false, error: 'install_failed', reason: _('The installation did not start.') };
			this.jobProgress = null;
			await this.refreshInventory();
			if (r.ok === true && this.isBroken(id)) {
				failed = { id, index: i, result: { ok: false, error: 'broken',
					reason: _('%s is installed but needs repair before it can be used.').format(this.pkg(id)?.name || id) } };
				break;
			}
			if (r.ok === true) {
				this.confirmedInstalled.add(id);
				installed.push(id);
				if (typeof r.reason === 'string' && r.reason) successReason = r.reason;
				if (Array.isArray(r.warnings)) warnings.push(...r.warnings);
			} else {
				failed = { id, index: i, result: r };
				break;
			}
		}
		if (!called) await this.refreshInventory();
		if (installed.length > 0 || modeSucceeded) await this.refreshPermissions();
		this.applying = false;
		this.jobProgress = null;
		if (failed) {
			const fr = failed.result || {};
			const failedPkg = this.pkg(failed.id);
			const failedName = failed.id === 'mode' ? (MODE_TITLE[this.mode] || _('Mode')) : (failedPkg?.name || failed.id);
			const blockers = Array.isArray(fr.blockers) ? fr.blockers : [];
			const failedReason = text(fr.reason, blockers.length ? blockers[0]
				: failed.id === 'mode' ? _('The mode change did not finish.') : _('The package could not be installed.'));
			const installedNames = installed.map((id) => this.pkg(id)?.name || id);
			const completed = Array.isArray(fr.results) ? fr.results.filter((x) => x && x.ok === true) : [];
			const partial = installed.length > 0 || completed.length > 0;
			this.applyResult = {
				ok: false,
				partial,
				installed: installed,
				failedId: failed.id,
				failedName: failedName,
				failedReason: failedReason,
				notAttempted: pkgIds.slice(failed.index + 1),
				blockers: blockers,
				warnings: warnings.concat(Array.isArray(fr.warnings) ? fr.warnings : []),
				reason: partial
					? _('Installed %s. %s could not be installed: %s').format(installedNames.join(', ') || _('some packages'), failedName, failedReason)
					: failedReason
			};
			this.focusAlert = true;
		} else {
			this.applyResult = {
				ok: true,
				installed: installed,
				warnings: warnings,
				reason: successReason || _('Installation finished. Check each item below.')
			};
		}
		this.draw();
	},

	async retryInstall() {
		if (this.applying || this.saving) return;
		const seq = ++this.stepSeq;
		this.message = '';
		this.applyResult = null;
		this.applyConfirmed = false;
		this.applyIds = [];
		await this.refreshInventory();
		if (seq !== this.stepSeq || this.applying) return;
		await this.loadReview();
		if (seq !== this.stepSeq || this.applying) return;
		this.step = 5;
		this.focusHeading = true;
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
			this.step < 6 && this.state !== 'complete' ? E('button', { type: 'button', class: 'u-link u-wiz-skip', disabled: this.applying || this.saving ? '' : null,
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
			E('p', { class: 'u-muted' }, [ _('Network setup and add-ons can be changed later in Settings.') ])
		]);

		const progress = E('div', { class: 'u-wiz-prog' }, [
			E('span', {}, [ _('Step %d of %d').format(index + 1, steps.length) ]),
			E('div', { class: 'u-wiz-bar', 'aria-hidden': 'true' }, [ E('i', { style: `width:${Math.round((index + 1) * 100 / steps.length)}%` }) ]),
			this.step < 6 && this.state !== 'complete' ? E('button', { type: 'button', class: 'u-link u-wiz-skip-sm', disabled: this.applying || this.saving ? '' : null,
				click: () => { if (!this.applying && !this.saving) this.skip(); } }, [ _('Skip setup') ]) : ''
		]);

		const content = this.stepContent();
		const main = E('div', { class: 'u-wiz-main' }, [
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
			case 1: return this.welcomeStep();
			case 2: return this.networkStep();
			case 3: return this.basicStep();
			case 4: return this.addonsStep();
			case 5: return this.reviewStep();
			case 6: return this.installStep();
			case 7: return this.wifiStep();
			case 8: return this.apsStep();
			default: return this.finishStep();
		}
	},

	/* 1 · Welcome */
	welcomeStep() {
		const model = this.board.model || this.info.board || _('Router');
		const mem = this.info.memory?.total;
		const root = this.info.root;
		const storageFree = root?.total ? kbText(root.avail ?? root.free) : kbText(this.caps().free_kb);
		const storageUsed = root?.total ? data.fmtBytes(Math.max(0, root.total - (root.avail ?? root.free ?? 0)) * 1024) : '';
		const storageText = root?.total
			? _('%s free of %s.').format(storageFree, data.fmtBytes(root.total * 1024)) + (storageUsed ? ' ' + _('%s used.').format(storageUsed) : '')
			: _('%s free.').format(storageFree);
		const rstate = this.radioState();
		const rcount = this.radioCount();
		const bands = this.radioBands();
		let radioTitle, radioDetail;
		if (rstate === 'present') {
			radioTitle = _('%d Wi-Fi radios').format(rcount);
			radioDetail = bands.length ? _('%s detected. They can broadcast local Wi-Fi.').format(bands.join(' and ')) : _('Local Wi-Fi hardware was detected.');
		} else if (rstate === 'none') {
			radioTitle = _('No Wi-Fi radios found');
			radioDetail = _('This router has no local Wi-Fi hardware.');
		} else {
			radioTitle = _('Wi-Fi hardware could not be checked');
			radioDetail = _('Reload this page to check again before adding Wi-Fi controls.');
		}
		const caps = this.caps();
		let pkgTitle, pkgDetail;
		if (!this.inv) {
			pkgTitle = _('Package downloads could not be checked');
			pkgDetail = _('You can still review the setup or open the panel.');
		} else if (caps.offline) {
			pkgTitle = _('Offline');
			pkgDetail = _('The router is marked offline. New features cannot be downloaded right now.');
		} else if (caps.install === true) {
			pkgTitle = _('Package downloads available');
			pkgDetail = caps.manager ? _('Package manager: %s.').format(caps.manager) : _('Required files are verified before install.');
		} else {
			pkgTitle = _('Package installation is not available');
			pkgDetail = text(caps.reason, _('You can finish setup with what is already installed.'));
		}
		const card = this.factCard(_('This router'), [
			this.infoRow(model, [
				boardText(this.board),
				mem ? _('%s RAM').format(data.fmtBytes(mem)) : '',
				this.info.ports ? _('%d ports').format(this.info.ports) : ''
			].filter(Boolean).join(' · ')),
			this.infoRow(radioTitle, radioDetail),
			this.infoRow(_('Writable storage'), storageText),
			this.infoRow(pkgTitle, pkgDetail)
		]);
		return {
			title: _('Set up EasyWRT on this router'),
			subtitle: _('Check what EasyWRT found on %s. Nothing has been changed yet.').format(model),
			body: [ card, E('p', { class: 'u-muted' }, [ _('Nothing is installed until you confirm.') ]) ],
			actions: this.actionBar([ this.button(_('Get started'), () => this.start(), true) ])
		};
	},

	/* 2 · Network setup */
	networkStep() {
		const rstate = this.radioState();
		const recommended = rstate === 'present' ? 'single' : 'router';
		const singleDisabled = rstate !== 'present';
		const options = [
			{ value: 'single', title: _('Single AP'), desc: _('One router provides Wi-Fi for your home. Adds Wi-Fi settings; no access point management.'),
				disabled: singleDisabled, tag: rstate === 'present' ? _('Recommended for this router') : (rstate === 'none' ? _('No local Wi-Fi radios were found') : _('Wi-Fi hardware could not be checked')) },
			{ value: 'multiap', title: _('Multi AP'), desc: _('This router plus other access points. Adds Wi-Fi settings and a controller to pair and manage them.'),
				disabled: false, tag: rstate === 'none' ? _('Controller only; local Wi-Fi controls stay hidden') : '' },
			{ value: 'router', title: _('Router only'), desc: _('Core panel only, with no Wi-Fi settings. For a wired router, or when you manage Wi-Fi elsewhere.'),
				disabled: false, tag: recommended === 'router' ? _('Recommended for this router') : '' }
		];
		if (!['single', 'multiap', 'router'].includes(this.mode) || (this.mode === 'single' && singleDisabled))
			this.mode = recommended;
		const cards = E('div', { class: 'u-cards', role: 'radiogroup', 'aria-label': _('How will you use this router?'), style: 'grid-template-columns:minmax(0,1fr)' },
			options.map((o) => {
				const input = E('input', { type: 'radio', name: 'onboarding-mode', value: o.value,
					checked: this.mode === o.value ? '' : null, disabled: o.disabled ? '' : null,
					change: () => { if (!o.disabled) {
						this.mode = o.value;
						if (this.mode === 'router') this.addons = this.addons.filter((id) => id !== 'usteer');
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
			subtitle: _('Choose how you manage your network. This changes which tools appear in the panel, not your Wi-Fi or network now.'),
			body: [ banner, cards, E('p', { class: 'u-muted' }, [ _('Mode changes the panel, not your network. Existing Wi-Fi and firewall settings are kept.') ]) ],
			actions: this.actionBar([
				this.button(_('Back'), () => this.back()),
				this.button(_('Continue'), () => this.advance(), true)
			])
		};
	},

	/* 3 · Basic settings */
	basicStep() {
		const sys = sections('system', 'system')[0] || {};
		const hostname = text(sys.hostname, _('Not set'));
		const tz = text(sys.zonename || sys.timezone, _('Not set'));
		const wan = (typeof set.wans === 'function' ? set.wans() : [])[0] || null;
		let wanText;
		if (!wan) wanText = _('No WAN connection was found.');
		else {
			const proto = set.PROTO_LABEL?.[wan.proto] || wan.proto || _('configured');
			const iface = (this.ifaces || []).find((i) => i.interface === wan['.name'] || i.interface === 'wan');
			wanText = iface ? (iface.up ? _('Connected via WAN (%s)').format(proto) : _('WAN (%s) is down').format(proto)) : _('WAN configured (%s)').format(proto);
		}
		const rows = [
			this.infoRow(_('Router name'), hostname),
			this.infoRow(_('Time zone'), tz),
			this.infoRow(_('Internet connection'), wanText),
			this.infoRow(_('Administrator password'), _('Not shown or changed here. If you need a new password, use the secure change flow.'))
		];
		return {
			title: _('Check basic settings'),
			subtitle: _('These are already set on your router. Keep them as they are, or edit them now.'),
			body: [
				this.factCard(_('Router settings'), rows),
				E('p', {}, [ this.link(_('Edit router settings'), 'admin/settings/management'), ' · ',
					this.link(_('Change WAN settings in the network editor'), 'admin/settings/internet'), ' · ',
					this.link(_('Change password'), 'admin/settings/management#password') ]),
				E('p', { class: 'u-muted' }, [ _('Nothing on this step changes your router. Existing credentials are never displayed.') ])
			],
			actions: this.actionBar([
				this.button(_('Back'), () => this.back()),
				this.button(_('Continue'), () => this.advance(), true)
			])
		};
	},

	/* 4 · Add-ons */
	addonsStep() {
		const caps = this.caps();
		const optional = this.optionalIds();
		const packages = (this.inv?.packages || []).filter((p) => optional.includes(p.id));
		const offline = !!caps.offline;
		const lowStorage = caps.writable === false || (caps.free_kb != null && caps.free_kb <= 0) || (caps.tmp_kb != null && caps.tmp_kb <= 0);
		const installOff = !this.inv || caps.install !== true;
		const banner = !this.inv
			? this.notice(_('Add-on availability could not be checked. You can continue without adding features.'), true)
			: offline
				? this.notice(_('No connection to the package server. New features can\'t be downloaded right now. Nothing will install on its own when the connection returns.'), true)
				: lowStorage
					? this.notice(caps.writable === false ? _('Router storage is not writable. New features can\'t be installed right now. Setup won\'t delete your files.')
						: _('There isn\'t enough free storage to install new features. Deselect optional items or free space first; setup won\'t delete your files.'), true)
					: installOff
						? this.notice(text(caps.reason, _('Package installation isn\'t available right now. You can continue with what is already installed.')), true)
						: '';
		const rows = packages.map((p) => {
			const info = OPTIONAL_INFO[p.id] || { name: p.name || p.id, summary: p.summary || '' };
			const broken = this.isBroken(p.id);
			const installed = this.isInstalled(p.id);
			const needsWifi = p.id === 'usteer' && this.mode === 'router';
			const pendingWifi = p.id === 'usteer' && !needsWifi && this.requiredIds().includes('wifi') && !this.isInstalled('wifi');
			const wifiPlanned = pendingWifi && p.reason === 'Missing dependency: easywrt-wifi.';
			const deps = Array.isArray(p.dependencies) && p.dependencies.length
				? _('Requires %s.').format(p.dependencies.map((d) => d === 'wifi' ? _('Wi-Fi controls') : d).join(', ')) : '';
			const unavailable = !installed && (offline || lowStorage || (p.available !== true && !wifiPlanned) || installOff || needsWifi);
			const reason = needsWifi ? _('Requires Wi-Fi controls.') : (!installed && p.reason && !wifiPlanned ? p.reason : '');
			const checked = installed || (!broken && this.addons.includes(p.id));
			const input = E('input', { type: 'checkbox', checked: checked ? '' : null,
				disabled: installed || broken || (unavailable && !checked) ? '' : null,
				change: (ev) => {
					if (installed || broken) return;
					if (ev.currentTarget.checked) {
						if (unavailable) { ev.currentTarget.checked = false; return; }
						if (!this.addons.includes(p.id)) this.addons.push(p.id);
					} else this.addons = this.addons.filter((id) => id !== p.id);
					this.review = null;
					this.reviewSeq = (this.reviewSeq || 0) + 1;
				} });
			const meta = broken ? [ _('Needs repair'), p.reason || '' ].filter(Boolean).join(' · ')
				: installed ? _('Already installed')
				: unavailable ? (reason || (lowStorage ? _('Not enough free storage right now') : _('Not available right now')))
				: (deps || p.summary || info.summary);
			return E('label', { class: `u-card${installed || unavailable || broken ? ' u-fdis' : ''}` }, [ input,
				E('span', { class: 'u-card-txt' }, [
					E('strong', {}, [ info.name || p.name || p.id ]),
					E('span', {}, [ info.summary || p.summary || '' ]),
					E('span', {}, [ meta ])
				]),
				E('span', { class: 'u-card-tick' }, [ data.icon('check') ])
			]);
		});
		const list = rows.length ? E('div', { class: 'u-cards', style: 'grid-template-columns:minmax(0,1fr)' }, rows)
			: E('p', { class: 'u-muted' }, [ _('No optional add-ons are available to choose.') ]);
		const free = caps.free_kb != null ? _('Free storage: %s.').format(kbText(caps.free_kb)) : '';
		const summary = this.addons.length
			? _('%d add-on%s selected.').format(this.addons.length, this.addons.length === 1 ? '' : 's')
			: _('No add-ons selected.');
		const actions = [ this.button(_('Back'), () => this.back()) ];
		if (offline || !this.inv) actions.push(this.button(_('Try again'), async () => { await this.refreshInventory(); this.draw(); }));
		actions.push(this.button(offline ? _('Continue offline') : _('Continue'), () => this.advance(), true));
		return {
			title: _('Add optional features'),
			subtitle: _('Choose only what you need now. You can add or remove these later in Settings → Add-ons.'),
			body: [ banner, list,
				E('p', { class: 'u-muted' }, [ [ summary, free, _('No connection? You can continue offline and add features later.') ].filter(Boolean).join(' ') ])
			],
			actions: this.actionBar(actions)
		};
	},

	/* 5 · Review */
	reviewStep() {
		const missing = this.missingIds().length;
		const nothing = missing === 0 && !this.modeChanged();
		const items = this.review?.items || [];
		const blockers = nothing ? [] : (this.review?.blockers || []);
		const warnings = nothing ? [] : (this.review?.warnings || []);
		const reason = nothing ? null : (this.review?.reason || this.caps().reason);
		const blockerText = nothing ? '' : (blockers.length ? blockers.join(' ') : (!this.review?.can_apply && reason ? reason : ''));
		const body = [];
		if (this.reviewLoading && !this.review) body.push(this.notice(_('Checking what will change…'), false));
		if (this.reviewError) body.push(this.notice(this.reviewError, true));
		if (blockerText) body.push(this.notice(blockerText, true));
		warnings.forEach((w) => body.push(this.notice(w, true)));
		const planRows = (this.reviewLoading && !this.review) ? [] : !this.review ? [ E('p', { class: 'u-muted' }, [ _('The installation plan could not be checked.') ]) ] : items.length ? items.map((it) => {
			const p = this.pkg(it.id);
			const broken = this.isBroken(it.id);
			const installed = this.isInstalled(it.id);
			const state = broken ? _('Needs repair')
				: it.action === 'remove' ? _('Will be removed')
					: it.action === 'keep' ? _('Kept')
						: it.action === 'unavailable' ? _('Unavailable')
							: installed ? _('Already installed') : _('Will be installed');
			const detail = it.reason || p?.reason || p?.summary || '';
			const tone = broken || it.action === 'unavailable' ? 'bad'
				: it.action === 'remove' ? 'warn'
					: installed || it.action === 'keep' ? 'ok' : 'info';
			return this.infoRow(p?.name || it.name || it.id, detail, state, tone);
		}) : [ E('p', { class: 'u-muted' }, [ _('Nothing new needs to be installed for this choice.') ]) ];
		body.push(this.factCard(this.review?.operation === 'mode' ? _('Will be changed') : _('Will be installed'), planRows));
		const sys = sections('system', 'system')[0] || {};
		const hostname = text(sys.hostname, _('current value'));
		const tz = text(sys.zonename || sys.timezone, _('current value'));
		body.push(this.factCard(_('Settings changes'), [
			this.infoRow(_('Keep basic settings'), _('Keep router name %s and time zone %s.').format(hostname, tz)),
			this.infoRow(_('Keep network and Wi-Fi'), _('Leave existing Wi-Fi networks, passwords and firewall rules as they are.'))
		]));
		const after = this.mode === 'multiap'
			? _('Configure Wi-Fi, then pair access points if you have any. Both steps can be skipped and finished later.')
			: this.mode === 'single'
				? _('Configure Wi-Fi if needed. You can finish it later in Settings.')
				: _('Finish setup and open the dashboard. You can change add-ons later in Settings.');
		body.push(this.factCard(_('After installation'), [ this.infoRow(_('Next steps'), after) ]));
		const loading = this.reviewLoading && !this.review;
		const canApply = !nothing && !!this.review?.can_apply;
		const modeInstalls = Array.isArray(this.review?.install_ids) ? this.review.install_ids.length : 0;
		const addonIds = Array.isArray(this.review?.ids) ? this.review.ids.length : 0;
		const installCount = this.review?.operation === 'mode'
			? Math.max(modeInstalls + addonIds, items.filter((it) => it.action === 'install').length)
			: (items.filter((it) => it.action === 'install').length || missing);
		const removeCount = Array.isArray(this.review?.remove_ids) && this.review.remove_ids.length
			? this.review.remove_ids.length : items.filter((it) => it.action === 'remove').length;
		const label = removeCount && !installCount
			? (removeCount === 1 ? _('Remove 1 item') : _('Remove %d items').format(removeCount))
			: removeCount && installCount
				? _('Apply %d changes').format(removeCount + installCount)
				: installCount === 1 ? _('Install 1 item') : _('Install %d items').format(installCount || items.length);
		const primary = canApply
			? this.button(label, () => this.advance(), true, loading)
			: this.button(_('Continue'), () => this.advance(), true, loading);
		return {
			title: _('Review before installing'),
			subtitle: _('Check what will change. Nothing is installed or changed until you confirm.'),
			body,
			actions: this.actionBar([
				this.button(_('Back'), () => this.back()),
				primary
			], loading || canApply || nothing ? '' : _('Installation is unavailable right now. Continue to see what happens next.'))
		};
	},

	/* 6 · Install */
	installStep() {
		const missingCount = this.missingIds().length;
		const nothing = missingCount === 0 && !this.modeChanged();
		const applied = this.applyResult;
		const items = this.selectedIds().map((id) => {
			const p = this.pkg(id);
			const it = (this.review?.items || []).find((x) => x.id === id);
			const required = this.requiredIds().includes(id);
			const broken = this.isBroken(id);
			const installed = this.isInstalled(id);
			const failed = !installed && applied && !applied.ok && applied.failedId === id;
			const status = installed ? _('Installed')
				: failed ? _('Failed')
					: broken ? _('Needs repair')
						: (it?.action === 'unavailable' ? _('Unavailable') : _('Not installed'));
			const detail = [ required ? _('Required for %s').format(MODE_TITLE[this.mode] || _('setup')) : _('Optional add-on'),
				failed ? applied.failedReason : (broken ? (p?.reason || it?.reason || '') : (it?.reason || '')) ].filter(Boolean).join(' · ');
			return this.infoRow(p?.name || it?.name || id, detail,
				status, installed ? 'ok' : (failed || broken || it?.action === 'unavailable' ? 'bad' : 'warn'));
		});
		const body = [];
		if (this.applying) body.push(this.notice(this.jobProgress || _('Installing packages. Nothing has been reported as installed yet.'), false));
		else if (applied && !applied.ok) {
			body.push(this.notice(text(applied.reason, _('The packages could not be installed.')), true));
			if (applied.partial && applied.notAttempted?.length)
				body.push(this.notice(_('Not attempted: %s.').format(applied.notAttempted.map((id) => this.pkg(id)?.name || id).join(', ')), true));
			(applied.blockers || []).forEach((b) => { if (b && b !== applied.reason && b !== applied.failedReason) body.push(this.notice(b, true)); });
			(applied.warnings || []).forEach((w) => body.push(this.notice(w, true)));
		}
		else if (applied && applied.ok) {
			body.push(this.notice(text(applied.reason, _('Installation finished. Check each item below.')), false));
			(applied.warnings || []).forEach((w) => body.push(this.notice(w, true)));
		}
		else if (this.reviewError) body.push(this.notice(this.reviewError, true));
		else if (this.reviewLoading && !this.review) body.push(this.notice(_('Checking installation status…'), false));
		else if (!nothing && this.review && !this.review.can_apply) body.push(this.notice(text(this.review.reason || this.review.blockers?.[0], _('Packages can\'t be installed right now.')), true));
		else if (!nothing && !this.review) body.push(this.notice(_('Installation status is unavailable.'), true));
		body.push(this.factCard(_('Installation'), items.length ? items : [ E('p', { class: 'u-muted' }, [ _('No packages need to be installed for this choice.') ]) ]));
		if (!nothing && this.review && !this.review.can_apply && !applied)
			body.push(E('p', { class: 'u-muted' }, [ _('Your existing settings are unchanged. You can continue with the features already installed and add more later in Settings.') ]));
		const actions = [ this.button(_('Back'), () => this.back(), false, this.applying) ];
		const loading = this.reviewLoading && !this.review;
		const canApply = !nothing && !!this.review?.can_apply;
		if (!nothing && ((applied && !applied.ok) || (!canApply && !applied && !loading)))
			actions.push(this.button(_('Retry'), () => this.retryInstall(), false, this.applying || loading));
		if (canApply && !applied && !this.applying)
			actions.push(this.button(_('Review remaining changes'), () => this.showStep(5), true, loading));
		else if (!this.applying)
			actions.push(this.button(_('Continue with installed features'), () => this.advance(), true, loading));
		const anyInstalled = this.selectedIds().some((id) => this.isInstalled(id));
		return {
			title: this.applyResult && !this.applyResult.ok ? (anyInstalled ? _('Installation finished with a problem') : _('Installation did not start')) : _('Install packages'),
			subtitle: _('Required packages install first, then optional add-ons. This page never reports a package as installed unless the router confirms it.'),
			body,
			actions: this.actionBar(actions)
		};
	},

	/* 7 · Configure Wi-Fi */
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

	/* 8 · Connect APs */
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

	/* 9 · Finish */
	finishStep() {
		const rows = [];
		const summaryIds = KNOWN.slice();
		for (const id of this.optionalIds()) if (!summaryIds.includes(id)) summaryIds.push(id);
		summaryIds.forEach((id) => {
			const p = this.pkg(id);
			if (!p) return;
			const selected = this.selectedIds().includes(id);
			const broken = this.isBroken(id);
			const installed = this.isInstalled(id);
			if (!installed && !selected && !broken) return;
			const setup = installed && p.action === 'setup';
			const status = installed ? (setup ? _('Needs setup') : _('Installed'))
				: broken ? _('Needs repair') : _('Not installed');
			const tone = installed ? (setup ? 'warn' : 'ok') : broken ? 'bad' : 'off';
			const detail = installed ? (p.reason || p.summary || '')
				: broken ? (p.reason || _('Reinstall this package to use it again.'))
					: _('Selected but not installed.');
			rows.push(this.infoRow(p.name || id, detail, status, tone));
		});
		if (!rows.length) rows.push(this.infoRow(_('Features'), _('Feature status could not be read.')));
		const links = [];
		[ 'adguard', 'usteer' ].forEach((id) => {
			const p = this.pkg(id);
			if (this.isInstalled(id) && this.routeUsable(p.route)) {
				const label = id === 'adguard' ? _('Open AdGuard Home') : _('Open uSteer');
				links.push(E('p', {}, [ this.link(label, p.route), ' ', E('span', { class: 'u-muted' }, [ p.action === 'setup' ? _('Finish setup before relying on this feature.') : '' ]) ]));
			}
		});
		const ap = this.pkg('multiap');
		if (this.isInstalled('multiap') && this.routeUsable(ap?.route))
			links.push(E('p', {}, [ this.link(_('Open Access Points'), ap.route) ]));
		const body = [ this.factCard(_('Summary'), rows) ];
		if (this.applyResult && !this.applyResult.ok) {
			body.push(this.applyResult.partial
				? this.notice(_('Installation finished with a problem: %s').format(text(this.applyResult.reason, _('some packages were not installed.'))), true)
				: this.notice(_('Installation did not run: %s').format(text(this.applyResult.reason, _('packages are unchanged.'))), true));
		}
		else if (this.mode && !this.isInstalled(this.mode === 'single' ? 'wifi' : this.mode === 'multiap' ? 'multiap' : null) && this.mode !== 'router')
			body.push(this.notice(_('The selected mode is not installed yet. You can install it later in Settings → Add-ons.'), true));
		if (links.length) body.push(this.factCard(_('Finish setting up'), links));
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
