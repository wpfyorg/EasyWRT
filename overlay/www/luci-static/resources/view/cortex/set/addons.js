'use strict';
'require view';
'require ui';
'require rpc';
'require cortex.set as set';
'require cortex.data as data';
'require cortex.featureinstall as featureinstall';

/* Settings > Add-ons.
 * Reads live package state from easywrt.addons. Installing and updating are
 * reviewed first; the router decides whether a change can be applied.
 * Licensed to the public under the Apache License 2.0.
 */

const callInventory = rpc.declare({ object: 'easywrt.addons', method: 'inventory', reject: true });
const callReview = rpc.declare({ object: 'easywrt.addons', method: 'review', params: [ 'ids', 'operation' ], reject: true });
const callApply = rpc.declare({ object: 'easywrt.addons', method: 'apply', params: [ 'ids', 'operation', 'confirm' ], reject: true });
const callApplyOptional = rpc.declare({ object: 'easywrt.addons', method: 'apply', params: [ 'ids', 'operation', 'confirm', 'optional' ], reject: true });
const callJobStatus = rpc.declare({ object: 'easywrt.addons', method: 'job_status', params: [ 'id' ], reject: true });
const callAdguardState = rpc.declare({ object: 'easywrt.addons', method: 'adguard_service_state', reject: true });
const callFeatureReview = rpc.declare({ object: 'easywrt.addons', method: 'feature_review', params: [ 'feature' ], reject: true });
const callFeatureApply = rpc.declare({ object: 'easywrt.addons', method: 'feature_apply', params: [ 'feature', 'confirm' ], reject: true });

/* the OpenWrt packages an add-on needs (as in guided setup) */
const FEATURE_BY_ADDON = {
	traffic: 'activity', history: 'history', latency: 'measurements', clientid: 'clients',
	chanai: 'channels', speedtest: 'measurements', adguard: 'protection', wifi: 'wifi_qr',
	sqm: 'sqm', cloud: 'cloud', vpn: 'vpn'
};

const JOB_POLL_MS = 800;
const JOB_MAX_POLLS = 150;
const FILTERS = [ [ 'installed', _('Installed') ], [ 'available', _('Available') ], [ 'updates', _('Updates') ] ];
const OUTCOME_KEY = 'easywrt.addons.outcome';

function str(v) {
	return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

function jobProgressText(job, busy) {
	const steps = Array.isArray(job?.steps) ? job.steps : [];
	const active = steps.find((s) => s && s.status === 'running') || steps.find((s) => s && s.status === 'pending');
	const detail = active ? str(active.text) || str(active.detail) : '';
	return detail ? `${busy} ${detail}` : busy;
}

function jobFailureText(job, fallback) {
	const steps = Array.isArray(job?.steps) ? job.steps : [];
	const failed = steps.find((s) => s && (s.status === 'failed' || s.ok === false));
	const blockers = Array.isArray(job?.blockers) ? job.blockers.map(str).filter(Boolean) : [];
	let reason = str(job?.reason) || blockers[0] || str(failed?.detail) || str(job?.error) || fallback;
	const partial = job?.partial === true || job?.result?.partial === true;
	if (partial && reason && !/^Only part/i.test(reason)) reason = _('Only part of the change was applied. ') + reason;
	return reason || _('The router did not apply this change.');
}

async function waitForJob(id, onProgress) {
	let failures = 0;
	for (let i = 0; i < JOB_MAX_POLLS; i++) {
		let raw;
		try {
			raw = await callJobStatus(id);
			failures = 0;
		} catch (e) {
			/* rpcd reloads at the end of a job, so a few calls can fail */
			if (++failures <= 5) {
				await new Promise((resolve) => window.setTimeout(resolve, JOB_POLL_MS));
				continue;
			}
			return { done: true, ok: false, error: 'progress',
				reason: _('Could not check whether the change finished. Refresh the add-ons list before trying again.') };
		}
		const job = raw && typeof raw === 'object' && raw.job && typeof raw.job === 'object' ? raw.job : raw;
		if (!job || typeof job !== 'object' || (!str(job.id) && job.done !== true))
			return { done: true, ok: false, error: 'not_found',
				reason: _('The router could not find this change. Refresh the add-ons list to check the result.') };
		if (job.error === 'not_found' || job.error === 'invalid_id')
			return { ...job, done: true, ok: false };
		if (onProgress) onProgress(job);
		if (job.done === true) return job;
		await new Promise((resolve) => window.setTimeout(resolve, JOB_POLL_MS));
	}
	return { done: true, ok: false, error: 'timeout',
		reason: _('The change is still running. Refresh the add-ons list to check the result.') };
}

async function callFeatureRetry(call, ...args) {
	let last;
	for (let attempt = 0; attempt < 5; attempt++) {
		try { return await call(...args); }
		catch (e) {
			last = e;
			if (attempt < 4) await new Promise((resolve) => window.setTimeout(resolve, JOB_POLL_MS));
		}
	}
	throw last;
}

function routeParts(route) {
	const raw = str(route).replace(/^\/+/, '');
	if (!raw) return null;
	const cut = raw.indexOf('#');
	const path = cut >= 0 ? raw.slice(0, cut) : raw;
	const hash = cut >= 0 ? raw.slice(cut + 1) : '';
	if (!/^admin\/[A-Za-z0-9_\-/]+$/.test(path) || path.includes('//') || path.includes('..'))
		return null;
	return { path, hash: hash && /^[A-Za-z0-9_\-=&%]+$/.test(hash) ? hash : null };
}

function routeHref(route) {
	const parts = routeParts(route);
	if (!parts) return null;
	const base = L.url(parts.path);
	return parts.hash ? `${base}#${parts.hash}` : base;
}

function genericRemovalBlocker(text) {
	return /^Only [A-Za-z0-9 ,-]+ can be removed here\.$/.test(str(text));
}

function readOutcome() {
	try {
		const raw = window.sessionStorage.getItem(OUTCOME_KEY);
		if (!raw) return null;
		window.sessionStorage.removeItem(OUTCOME_KEY);
		const saved = JSON.parse(raw);
		return saved && str(saved.title) ? { title: str(saved.title), text: str(saved.text) } : null;
	} catch (e) { return null; }
}

function saveOutcome(outcome) {
	try { window.sessionStorage.setItem(OUTCOME_KEY, JSON.stringify(outcome)); } catch (e) {}
}

function depName(dep) {
	if (typeof dep === 'string') return dep.trim() || null;
	if (!dep || typeof dep !== 'object') return null;
	return str(dep.name) || str(dep.id) || str(dep.package) || null;
}

function removalGuidance(raw) {
	const vals = [
		raw.remove_blocker,
		raw.remove_reason, raw.removeReason, raw.removal_reason, raw.removalReason,
		raw.can_remove_reason, raw.canRemoveReason, raw.removal_blocker,
		raw.remove_guidance, raw.removal_guidance, raw.guidance, raw.blocker
	];
	for (const group of [ raw.remove, raw.removal ])
		if (group && typeof group === 'object') vals.push(group.reason, group.blocker, group.guidance);
	for (const v of vals) {
		const text = str(v);
		if (text) return text;
	}
	return null;
}

function normalizeEntry(raw) {
	if (!raw || typeof raw !== 'object' || !str(raw.id)) return null;
	const id = str(raw.id);
	const rawState = str(raw.state);
	const installed = raw.installed === true || rawState === 'installed' || rawState === 'broken';
	let route = routeParts(raw.route) ? str(raw.route) : null;
	let state = [ 'installed', 'available', 'unavailable', 'broken' ].includes(rawState) ? rawState : null;
	if (state === 'broken') state = 'broken';
	else if (installed) state = 'installed';
	else if (state !== 'unavailable' && raw.available === false) state = 'unavailable';
	else if (!state) state = 'available';
	const available = state !== 'unavailable' && state !== 'broken' && raw.available !== false;
	const rawAction = str(raw.action);
	let action = [ 'open', 'setup', 'install', 'unavailable' ].includes(rawAction) ? rawAction : null;
	if (rawAction === 'update') action = 'unavailable';
	if (!action) action = installed ? (route ? 'open' : 'unavailable') : (available ? 'install' : 'unavailable');
	if (installed && action === 'install') action = route ? 'open' : 'unavailable';
	if (!installed && action !== 'install') action = available ? 'install' : 'unavailable';
	if (state === 'broken' || action === 'unavailable') route = null;
	const removeGuidance = removalGuidance(raw) ||
		(installed && raw.can_remove === false && state === 'installed' && action === 'open' ? str(raw.reason) || null : null);
	const hideGenericRemoval = (id === 'wifi' || id === 'multiap') && installed && state === 'installed' &&
		genericRemovalBlocker(removeGuidance);
	return {
		id,
		name: str(raw.name) || id,
		package: str(raw.package) || null,
		summary: str(raw.summary),
		installed,
		available,
		state,
		version: str(raw.version) || null,
		update_available: raw.update_available === true,
		action,
		route,
		reason: str(raw.reason) || null,
		can_remove: raw.can_remove === true,
		remove_guidance: hideGenericRemoval ? null : removeGuidance,
		dependencies: Array.isArray(raw.dependencies) ? raw.dependencies.map(depName).filter(Boolean) : [],
		missing: Array.isArray(raw.missing) ? raw.missing.map(str).filter(Boolean) : []
	};
}

function normalizeInventory(raw) {
	const src = raw && typeof raw === 'object' ? raw : {};
	const caps = src.capabilities && typeof src.capabilities === 'object' ? src.capabilities : {};
	const bool = (v) => typeof v === 'boolean' ? v : null;
	const kb = (v) => Number.isFinite(v) && v >= 0 ? v : null;
	return {
		mode: str(src.mode) || null,
		capabilities: {
			package_manager: bool(caps.package_manager),
			manager: str(caps.manager) || null,
			install: bool(caps.install),
			reason: str(caps.reason) || null,
			writable: bool(caps.writable),
			free_kb: kb(caps.free_kb),
			tmp_kb: kb(caps.tmp_kb),
			offline: caps.offline === true
		},
		packages: Array.isArray(src.packages) ? src.packages.map(normalizeEntry).filter(Boolean) : []
	};
}

function normalizeAdguardState(raw) {
	if (!raw || typeof raw !== 'object' || raw.ok === false || !raw.ownership || typeof raw.ownership !== 'object')
		return null;
	return {
		ownership: { mode: str(raw.ownership.mode) || null, origin: str(raw.ownership.origin) || null },
		installed: raw.installed === true,
		ready: raw.ready === true,
		setup: raw.setup === true
	};
}

function normalizeReview(raw, pkg, kind) {
	const src = raw && typeof raw === 'object' ? raw : {};
	const operation = [ 'install', 'remove', 'repair' ].includes(str(src.operation))
		? str(src.operation) : kind === 'remove' ? 'remove' : kind === 'repair' ? 'repair' : 'install';
	const items = Array.isArray(src.items) ? src.items.filter((x) => x && typeof x === 'object').map((x) => ({
		id: str(x.id) || null,
		name: str(x.name) || str(x.id) || _('Add-on'),
		action: str(x.action) || null,
		reason: str(x.reason) || null
	})) : [];
	const list = (v) => Array.isArray(v) ? v.map(str).filter(Boolean) : [];
	const ids = Array.isArray(src.ids) ? src.ids.map(str).filter(Boolean) : [];
	const packages = Array.isArray(src.packages) ? src.packages.filter((x) => x && typeof x === 'object' && str(x.name)).map((x) => ({
		name: str(x.name), size_kb: Number.isFinite(x.size_kb) ? x.size_kb : null
	})) : null;
	const optional = Array.isArray(src.optional) ? src.optional.filter((x) => x && typeof x === 'object' && str(x.name)).map((x) => ({
		name: str(x.name), label: str(x.label) || str(x.name), size_kb: Number.isFinite(x.size_kb) ? x.size_kb : null
	})) : [];
	return {
		ok: src.ok !== false,
		ids: ids.length ? ids : [ pkg.id ],
		items,
		blockers: list(src.blockers),
		warnings: list(src.warnings),
		can_apply: src.can_apply === true,
		reason: str(src.reason) || null,
		operation,
		packages,
		optional,
		hasPackagePlan: Array.isArray(src.packages)
	};
}

function fmtKb(kb) {
	if (!Number.isFinite(kb)) return '';
	if (kb >= 1024) return `${(kb / 1024).toFixed(kb >= 10240 ? 0 : 1)} MB`;
	return `${Math.round(kb)} KB`;
}

function actionLabel(action) {
	return { install: _('Install'), update: _('Update'), remove: _('Remove'), repair: _('Repair'), setup: _('Set up'), open: _('Open'), unavailable: _('Unavailable') }[action] || '';
}

function guidanceContent(text) {
	const value = str(text);
	const needle = 'Wi-Fi Optimization';
	const at = value.indexOf(needle);
	if (at < 0) return [ value ];
	return [ value.slice(0, at),
		E('a', { class: 'u-link', href: L.url('admin/settings/profiles') }, [ needle ]),
		value.slice(at + needle.length) ];
}

function list(title, rows, cls) {
	if (!rows.length) return '';
	return E('div', { style: 'margin-top:12px' }, [
		E('strong', { style: 'display:block;font-size:13px;color:var(--u-t1);margin-bottom:4px' }, [ title ]),
		E('ul', { class: cls || null, style: 'margin:0;padding-left:18px;font-size:13px;line-height:20px' },
			rows.map((row) => E('li', {}, guidanceContent(row))))
	]);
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
			Promise.resolve().then(() => set.useStyles()).catch(() => {}),
			Promise.resolve().then(() => callInventory()).catch((e) => ({ __error: e?.message || 'unavailable' })),
			routeWritable([ 'admin', 'settings', 'addons' ]),
			Promise.resolve().then(() => callAdguardState()).catch(() => null)
		]).then((res) => [ res[0], res[1], res[2], res[3] ]);
	},

	render(result) {
		const inv = Array.isArray(result) ? result[1] : result;
		this.readOnly = Array.isArray(result) && result[2] === false;
		this.adguardState = normalizeAdguardState(Array.isArray(result) ? result[3] : null);
		if (!document.getElementById('ew-addons-mobile-style'))
			document.head.append(E('style', { id: 'ew-addons-mobile-style' },
				[ '@media (max-width: 768px) { .ew-addons { padding-top: 60px; } .ew-addons .btn { height: auto; min-height: 44px; max-width: 100%; white-space: normal; line-height: 1.4; } }' ]));
		this.root = E('div', { class: 'u-set ew-addons' });
		this.filter = 'installed';
		this.busy = null;
		this.actionError = null;
		this.reviewOpener = null;
		this.applying = false;
		this.actionOutcome = readOutcome();
		if (inv === undefined) {
			this.loading = true;
			this.inv = normalizeInventory(null);
			this.draw();
			Promise.resolve().then(() => this.refresh(true));
		} else {
			this.loading = false;
			this.applyInventory(inv);
			this.draw();
			if (this.loadError)
				requestAnimationFrame(() => this.root.querySelector('[role="alert"]')?.focus());
		}
		return this.root;
	},

	applyInventory(raw) {
		if (raw && raw.__error !== undefined) {
			this.inv = normalizeInventory(null);
			this.loadError = {
				title: _('Could not load add-ons'),
				text: _('Check the router connection and try again.')
			};
			return;
		}
		if (raw && typeof raw === 'object' && raw.error && !Array.isArray(raw.packages)) {
			this.inv = normalizeInventory(null);
			this.loadError = {
				title: _('Could not load add-ons'),
				text: str(raw.reason) || str(raw.error) || _('Check the router connection and try again.')
			};
			return;
		}
		this.loadError = null;
		this.inv = normalizeInventory(raw);
		this.applyAdguardOwnership();
	},

	applyAdguardOwnership() {
		const pkg = this.inv.packages.find((p) => p.id === 'adguard');
		const state = this.adguardState;
		if (!pkg || !state) return;
		const mode = state.ownership?.mode;
		if (pkg.installed && pkg.state === 'installed' && pkg.route && pkg.action !== 'unavailable') {
			if (mode === 'managed' || mode === 'connected') {
				const ready = state.ready === true && state.setup !== true;
				pkg.action = ready ? 'open' : 'setup';
				pkg.reason = ready ? null : _('Finish setting up %s.').format(pkg.name);
			} else {
				pkg.action = 'setup';
				pkg.reason = _('Connect or import %s in EasyWRT.').format(pkg.name);
			}
		}
		if (mode === 'managed') pkg.remove_guidance = _('Remove %s on its page first.').format(pkg.name);
		else if (mode === 'connected') pkg.remove_guidance = _('Disconnect EasyWRT from %s on its page first.').format(pkg.name);
	},

	async refresh(force) {
		if ((this.loading && !force) || this.busy) return;
		this.loading = true;
		this.loadError = null;
		this.actionError = null;
		this.draw();
		try {
			const [ inv, state ] = await Promise.all([
				callInventory(),
				Promise.resolve().then(() => callAdguardState()).catch(() => null)
			]);
			this.adguardState = normalizeAdguardState(state);
			this.applyInventory(inv);
		} catch (e) {
			this.applyInventory({ __error: e?.message || 'unavailable' });
		} finally {
			this.loading = false;
			this.draw();
			if (this.loadError) this.root.querySelector('[role="alert"]')?.focus();
		}
	},

	counts() {
		const packages = this.inv.packages;
		return {
			installed: packages.filter((p) => p.installed).length,
			available: packages.filter((p) => !p.installed).length,
			updates: packages.filter((p) => p.installed && p.update_available).length
		};
	},

	listFor(filter) {
		const packages = this.inv.packages;
		if (filter === 'available') return packages.filter((p) => !p.installed);
		if (filter === 'updates') return packages.filter((p) => p.installed && p.update_available);
		return packages.filter((p) => p.installed);
	},

	installable(p) {
		const caps = this.inv.capabilities;
		return !this.readOnly && !p.installed && p.available && p.action === 'install' && !caps.offline &&
			caps.install !== false && caps.package_manager !== false && caps.writable !== false;
	},

	repairReason(p, fallback) {
		let reason = p.reason || fallback;
		if (p.state === 'broken' && !this.readOnly) return reason;
		if (this.readOnly)
			return reason.replace(/Choose Repair to restore the add-on\./g, _('Ask an admin to repair it.'));
		return reason.replace(/Choose Repair to restore the add-on\./g, _('Update EasyWRT to restore it.'));
	},

	stateInfo(p) {
		const caps = this.inv.capabilities;
		const version = p.version ? [ p.version ] : [];
		if (p.state === 'broken') {
			const reason = this.repairReason(p, _('Integration files are incomplete. Choose Repair to restore the add-on.'));
			return { text: [ _('Needs repair'), ...version, reason ].join(' · '), cls: 'u-warn', detail: p.package ? _('Package: %s').format(p.package) : null };
		}
		if (p.installed) {
			const parts = [ _('Installed'), ...version ];
			if (p.action === 'unavailable')
				return { text: [ ...parts, this.repairReason(p, _('Integration not available')) ].join(' · '), cls: 'u-warn' };
			if (p.action === 'setup')
				return { text: [ ...parts, _('Setup needed') ].join(' · '), cls: 'u-warn' };
			if (p.update_available)
				return { text: [ ...parts, _('Updating add-ons is unavailable on this router') ].join(' · '), cls: 'u-warn' };
			if (routeHref(p.route))
				return { text: parts.join(' · '), cls: null };
			return { text: [ ...parts, p.reason || _('Integration not available') ].join(' · '), cls: 'u-warn' };
		}
		if (this.installable(p))
			return { text: [ _('Not installed'), ...version, _('Ready to install') ].join(' · '), cls: 'u-muted' };
		const reason = p.reason || caps.reason ||
			(caps.offline ? _("Can't install while offline") :
				caps.install === false || caps.package_manager === false ? _('Installing is unavailable on this router') :
					caps.writable === false ? _('Router storage is read-only') : _('Not available on this router'));
		return { text: [ _('Unavailable'), ...version, reason ].join(' · '), cls: 'u-warn' };
	},

	actionsFor(p) {
		const busy = !!this.busy;
		const nodes = [];
		if (p.state === 'broken') {
			if (!this.readOnly)
				nodes.push(E('button', { type: 'button', class: 'btn', 'data-action': 'repair', disabled: busy ? '' : null,
					click: (ev) => this.startReview(p, 'repair', ev.currentTarget) }, [ _('Repair') ]));
			return nodes;
		}
		if (p.action === 'unavailable') return nodes;
		if (p.installed) {
			const href = routeHref(p.route);
			if (href) {
				const setup = p.action === 'setup';
				nodes.push(E('a', { class: setup ? 'btn' : 'btn primary', href,
					'data-action': setup ? 'setup' : 'open' }, [ setup ? _('Set up') : _('Open') ]));
			}
			if (p.missing.length && FEATURE_BY_ADDON[p.id] && !this.readOnly)
				nodes.push(E('button', { type: 'button', class: 'btn', 'data-action': 'install-packages', disabled: busy ? '' : null,
					click: async () => {
						const label = p.missing.join(', ');
						const res = await featureinstall.reviewInstall(FEATURE_BY_ADDON[p.id], label);
						if (res?.ok) await this.refresh();
					} }, [ data.icon('download'), _('Install %s').format(p.missing.join(', ')) ]));
			if (p.can_remove === true && !this.readOnly)
				nodes.push(E('button', { type: 'button', class: 'btn', 'data-action': 'remove', disabled: busy ? '' : null,
					click: (ev) => this.startReview(p, 'remove', ev.currentTarget) }, [ _('Remove') ]));
			return nodes;
		}
		if (this.installable(p))
			nodes.push(E('button', { type: 'button', class: 'btn primary', 'data-action': 'install', disabled: busy ? '' : null,
				click: (ev) => this.startReview(p, 'install', ev.currentTarget) }, [ _('Install') ]));
		return nodes;
	},

	notice(title, text, kind, actions, focusable) {
		const bad = kind === 'bad';
		const warn = kind === 'warn' || bad;
		const iconName = kind === 'info' ? 'info' : 'triangle-alert';
		const icon = data && typeof data.icon === 'function' ? data.icon(iconName) : '';
		return E('div', { class: `u-sinfo${warn ? ' warn' : ''}`, role: bad ? 'alert' : 'status',
			tabindex: focusable || bad ? '-1' : null }, [
			icon,
			E('div', { style: 'flex:1;min-width:0' }, [
				E('strong', { class: bad ? 'u-bad' : warn ? 'u-warn' : '' }, [ title ]),
				text ? E('div', {}, [ text ]) : '',
				actions && actions.length ? E('div', { style: 'display:flex;flex-wrap:wrap;gap:8px;margin-top:8px' }, actions) : ''
			])
		]);
	},

	entry(p) {
		const state = this.stateInfo(p);
		const actions = this.actionsFor(p);
		const details = E('div', { style: 'display:flex;flex-direction:column;gap:4px;flex:1 1 240px;min-width:0' }, [
			E('strong', { style: 'font-size:15px;font-weight:600;color:var(--u-t1)' }, [ p.name ]),
			p.summary ? E('span', { style: 'font-size:13px;color:var(--u-t2)' }, [ p.summary ]) : '',
			E('span', { class: state.cls, style: 'font-size:12px', 'data-tip': state.detail || null }, [ state.text ]),
			...(p.installed && p.missing.length ? [
				E('span', { class: 'u-warn', style: 'font-size:12px' }, [ data.icon('triangle-alert'), ' ', _('Needs extra packages to work.') ]),
				E('span', { class: 'u-muted', style: 'font-size:12px' }, [ _('Packages: %s').format(p.missing.join(', ')) ])
			] : []),
			p.remove_guidance && p.installed && p.can_remove !== true && p.remove_guidance !== p.reason && !state.text.includes(p.remove_guidance)
				? E('span', { class: 'u-warn', style: 'font-size:12px' }, guidanceContent(p.remove_guidance)) : ''
		]);
		return E('div', { class: 'ew-addon', 'data-addon': p.id,
			style: 'display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px 24px;padding:12px 0;border-top:1px solid var(--u-div)' }, [
			details,
			actions.length ? E('div', { style: 'display:flex;flex-wrap:wrap;align-items:center;gap:8px' }, actions) : ''
		]);
	},

	emptyText(filter) {
		if (!this.inv.packages.length) return _('No add-ons are available on this router.');
		if (filter === 'available') return _('No add-ons are available to install.');
		if (filter === 'updates') return _('Add-on updates are not available on this router yet.');
		return _('No add-ons are installed.');
	},

	draw() {
		if (!this.root) return;
		const children = [ E('h2', {}, [ _('Add-ons') ]) ];
		const retry = () => E('button', { type: 'button', class: 'btn', disabled: this.loading ? '' : null,
			click: () => this.refresh() }, [ _('Retry') ]);

		if (this.actionOutcome) {
			children.push(this.notice(this.actionOutcome.title, this.actionOutcome.text, 'info'));
		}
		if (this.loadError) {
			children.push(this.notice(this.loadError.title, this.loadError.text, 'bad', [ retry() ], true));
		} else {
			const caps = this.inv.capabilities;
			if (this.readOnly) {
				children.push(this.notice(_('Read-only access'),
					_('You can view add-ons here. Changing them requires administrator write access.'), 'warn'));
			}
			if (caps.offline) {
				children.push(this.notice(_("Can't reach software sources"),
					caps.reason || _("This router can't download packages right now. Installed add-ons still work."),
					'warn', [ retry() ]));
			} else if (caps.install === false || caps.package_manager === false || caps.writable === false) {
				children.push(this.notice(_('Installing is unavailable'),
					caps.reason || _('This router cannot install packages right now. Installed add-ons still work.'),
					'warn', [ retry() ]));
			}
			if (this.actionError) {
				children.push(this.notice(this.actionError.title, this.actionError.text, 'bad', null, true));
			}
			if (this.busy) {
				const updating = this.busy.kind === 'update';
				const removing = this.busy.kind === 'remove';
				const applying = this.busy.phase === 'apply';
				const title = applying
					? _('%s %s').format(removing ? _('Removing') : updating ? _('Updating') : _('Installing'), this.busy.pkg.name)
					: _('Checking %s').format(this.busy.pkg.name);
				const text = applying
					? _('Other add-on changes are unavailable until it finishes.')
					: _('Reading package requirements before anything is changed.');
				children.push(this.notice(title, text, 'info'));
			}
			if (this.loading) {
				children.push(E('p', { class: 'u-muted', role: 'status' }, [ _('Loading add-ons…') ]));
			} else {
				const counts = this.counts();
				const cap = E('div', { class: 'u-cap', role: 'group', 'aria-label': _('Filter add-ons') },
					FILTERS.map(([ id, label ]) => E('button', {
						type: 'button', 'data-filter': id, 'aria-pressed': String(this.filter === id),
						class: this.filter === id ? 'active' : '', disabled: this.busy ? '' : null,
						click: () => {
							this.filter = id;
							this.draw();
							this.root.querySelector(`[data-filter="${id}"]`)?.focus();
						}
					}, [
						E('span', {}, [ label ]),
						E('span', { class: this.filter === id ? '' : 'u-muted', style: 'font-size:12px' }, [ String(counts[id]) ])
					])));
				const box = E('section', { class: 'u-sbox' }, [
					E('div', { style: 'padding-bottom:12px' }, [ cap ]),
					this.listFor(this.filter).length
						? E('div', {}, this.listFor(this.filter).map((p) => this.entry(p)))
						: E('div', { class: 'u-sempty' }, [ this.emptyText(this.filter) ])
				]);
				children.push(box);
			}
		}
		this.root.replaceChildren(...children);
	},

	async startReview(pkg, kind, opener) {
		if (this.busy || this.readOnly) return;
		this.actionError = null;
		this.actionOutcome = null;
		this.reviewOpener = { id: pkg.id, action: opener?.getAttribute?.('data-action') || kind };
		this.busy = { phase: 'review', pkg, kind };
		this.draw();
		try {
			const feature = kind === 'remove' || kind === 'repair' ? null : FEATURE_BY_ADDON[pkg.id];
			const featureReq = feature ? callFeatureReview(feature).catch(() => ({ ok: false, __error: true })) : null;
			const raw = await callReview([ pkg.id ], kind === 'remove' ? 'remove' : kind === 'repair' ? 'repair' : 'install');
			const review = normalizeReview(raw, pkg, kind);
			if (feature)
				review.featureReview = await featureReq;
			this.busy = null;
			this.draw();
			this.showReview(pkg, kind, review);
		} catch (e) {
			this.busy = null;
			this.actionError = {
				title: _('Could not review %s').format(pkg.name),
				text: _('Check the router connection and try again.')
			};
			this.draw();
			this.root.querySelector('[role="alert"]')?.focus();
		}
	},

	bindReviewKeys() {
		this.unbindReviewKeys();
		const modal = document.querySelector('#modal_overlay .modal') || document.querySelector('.modal');
		this.reviewCleanup = modal ? set.modalKeys(modal, { isBusy: () => this.applying, onClose: () => this.closeReview() }) : null;
	},

	unbindReviewKeys() {
		if (this.reviewCleanup) this.reviewCleanup();
		this.reviewCleanup = null;
	},

	closeReview() {
		const opener = this.reviewOpener;
		this.unbindReviewKeys();
		ui.hideModal();
		const row = opener && this.root
			? [...this.root.querySelectorAll('[data-addon]')].find((n) => n.getAttribute('data-addon') === opener.id)
			: null;
		const target = row?.querySelector(`[data-action="${opener?.action}"]`) ||
			row?.querySelector('[data-action], a[href], button:not([disabled])') ||
			this.root?.querySelector('.ew-addon [data-action], .ew-addon a[href], .ew-addon button:not([disabled])') ||
			this.root?.querySelector('h2');
		if (target && target.isConnected) {
			if (!target.hasAttribute('tabindex') && (target.tagName === 'DIV' || target.tagName === 'H2')) target.setAttribute('tabindex', '-1');
			target.focus();
		}
		this.reviewOpener = null;
	},

	showReview(pkg, kind, review) {
		const removing = kind === 'remove';
		const repairing = kind === 'repair';
		const fr = review.featureReview || null;
		const plan = !removing && review.hasPackagePlan;
		const planned = plan ? review.packages.map((p) => p.name) : [];
		const missingPkgs = fr && Array.isArray(fr.missing) ? fr.missing.filter((name) => !planned.includes(name)) : [];
		const featureBlocked = !removing && fr && missingPkgs.length > 0 && fr.can_apply !== true;
		const featureReason = featureBlocked
			? (str(fr.reason) || (fr.blockers && fr.blockers[0]) || _('Its OpenWrt packages cannot be installed right now.'))
			: null;
		const allowed = review.ok !== false && review.can_apply === true;
		const title = removing ? _('Review removal') : repairing ? _('Review repair') : _('Review install');
		const subtitle = _('%s · EasyWRT add-on').format(pkg.name);
		const status = E('div', { role: 'status', tabindex: '-1', class: 'u-muted', style: 'margin-top:12px;font-size:13px' });
		const optionalBoxes = [];
		const cancel = E('button', { type: 'button', class: 'btn', click: () => {
			if (this.applying) return;
			this.closeReview();
		} }, [ _('Cancel') ]);
		const confirm = E('button', { type: 'button', class: 'btn primary', disabled: allowed ? null : '', click: () => {
			const optional = optionalBoxes.filter((b) => b.checked).map((b) => b.getAttribute('data-package'));
			this.applyReview(pkg, kind, review, { confirm, cancel, status, optional });
		} }, [ removing ? _('Remove %s').format(pkg.name) : repairing ? _('Repair %s').format(pkg.name) : _('Install %s').format(pkg.name) ]);

		const items = (review.items.length ? review.items : [ {
			id: pkg.id, name: pkg.name, action: kind, reason: pkg.reason || ''
		} ]).slice();
		if (!removing && missingPkgs.length)
			items.push({ id: null, name: missingPkgs.join(', '), action: 'install', reason: _('OpenWrt package needed by %s').format(pkg.name) });
		const itemNodes = items.map((item) => E('div', { style: 'padding:4px 0;font-size:13px' }, [
			E('strong', { style: 'color:var(--u-t1);font-weight:500' }, [ item.name ]),
			item.action || item.reason ? E('div', { class: 'u-muted', style: 'font-size:12px' }, [
				[ actionLabel(item.action), item.reason ].filter(Boolean).join(' · ')
			]) : ''
		]));
		if (plan) {
			for (const p of review.packages) {
				itemNodes.push(E('div', { style: 'padding:4px 0;font-size:13px' }, [
					E('strong', { style: 'color:var(--u-t1);font-weight:500' }, [ p.name ]),
					E('div', { class: 'u-muted', style: 'font-size:12px' }, [
						[ _('OpenWrt package needed by %s').format(pkg.name), fmtKb(p.size_kb) ].filter(Boolean).join(' · ')
					])
				]));
			}
		}
		if (plan && review.optional.length) {
			for (const opt of review.optional) {
				const box = E('input', { type: 'checkbox', 'data-package': opt.name });
				optionalBoxes.push(box);
				itemNodes.push(E('label', { style: 'display:flex;align-items:flex-start;gap:8px;padding:4px 0;font-size:13px;cursor:pointer' }, [
					box,
					E('span', {}, [
						E('strong', { style: 'color:var(--u-t1);font-weight:500' }, [ opt.name ]),
						E('span', { class: 'u-muted', style: 'font-size:12px' }, [
							' · ' + [ _('Adds %s').format(opt.label), fmtKb(opt.size_kb) ].filter(Boolean).join(' · ')
						])
					])
				]));
			}
		}

		const caps = this.inv.capabilities;
		const requirements = [];
		if (!removing) {
			if (caps.free_kb != null) requirements.push(_('%s free on flash').format(fmtKb(caps.free_kb)));
			if (caps.tmp_kb != null) requirements.push(_('%s free in temporary storage').format(fmtKb(caps.tmp_kb)));
			if (caps.writable === false) requirements.push(_('Router storage is read-only.'));
			if (caps.offline) requirements.push(_("Can't download packages while offline."));
		}
		if (pkg.dependencies.length) requirements.push(_('Depends on: %s').format(pkg.dependencies.join(', ')));
		if (featureReason) requirements.push(featureReason);
		if (fr && fr.__error) requirements.push(_('Its OpenWrt packages could not be checked.'));
		if (!review.can_apply) requirements.push(review.reason || _('This change cannot be applied on this router right now.'));

		const body = E('div', {}, [
			E('div', { class: 'u-muted', style: 'font-size:13px;margin:-8px 0 16px' }, [ subtitle ]),
			E('strong', { style: 'display:block;font-size:13px;color:var(--u-t1);margin-bottom:4px' },
				[ removing ? _('Packages to remove') : repairing ? _('Packages to reinstall') : _('Packages to install') ]),
			E('div', {}, itemNodes),
			review.blockers.length ? list(_('Blockers'), review.blockers, 'u-warn') : '',
			review.warnings.length ? list(_('Warnings'), review.warnings, 'u-warn') : '',
			requirements.length ? list(_('Requirements'), requirements) : '',
			status,
			E('div', { class: 'button-row' }, [ cancel, confirm ])
		]);
		ui.showModal(title, [ body ]);
		this.bindReviewKeys();
		requestAnimationFrame(() => requestAnimationFrame(() => {
			if (!status.isConnected) return;
			(allowed ? confirm : cancel).focus();
		}));
	},

	routeSignature() {
		return this.inv.packages
			.filter((p) => p.installed && p.route)
			.map((p) => `${p.id}:${p.route}`)
			.sort()
			.join('\n');
	},

	refreshNavigation() {
		try {
			if (ui && ui.menu && typeof ui.menu.flushCache === 'function') ui.menu.flushCache();
		} catch (e) {}
		try {
			if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function')
				window.location.reload();
		} catch (e) {}
	},

	async applyReview(pkg, kind, review, controls) {
		if (this.applying || this.readOnly || !review || review.ok === false || review.can_apply !== true) return;
		const { confirm, cancel, status } = controls;
		this.applying = true;
		this.actionOutcome = null;
		confirm.disabled = cancel.disabled = true;
		const busy = kind === 'remove' ? _('Removing %s…').format(pkg.name) : kind === 'repair' ? _('Repairing %s…').format(pkg.name) : _('Installing %s…').format(pkg.name);
		const showFailure = (reason) => {
			status.className = 'u-bad';
			status.setAttribute('role', 'alert');
			status.textContent = reason;
			confirm.disabled = cancel.disabled = false;
			status.focus();
		};
		status.className = 'u-muted';
		status.setAttribute('role', 'status');
		status.textContent = busy;
		this.busy = { phase: 'apply', pkg, kind };
		this.draw();
		try {
			const ids = review.ids && review.ids.length ? review.ids : [ pkg.id ];
			const operation = [ 'remove', 'repair' ].includes(review.operation) ? review.operation : 'install';
			const usePlan = operation === 'install' && review.hasPackagePlan === true;
			const beforeRoutes = this.routeSignature();
			let removeWarnings = [];
			const installedIds = [];
			for (const one of ids) {
				const res = usePlan
					? await callApplyOptional(ids.length === 1 ? ids : [ one ], operation, true, controls.optional || [])
					: await callApply(ids.length === 1 ? ids : [ one ], operation, true);
				if (!res || res.ok !== true) {
					const reason = str(res?.reason) || (res?.error === 'install_unavailable'
						? _('Installation is not available on this router yet.')
						: str(res?.error) || _('The router did not apply this change.'));
					const prefix = installedIds.length ? _('Already installed: %s. ').format(installedIds.join(', ')) : '';
					showFailure(prefix + reason);
					return;
				}
				if (res.accepted === true) {
					const job = res.job && typeof res.job === 'object' ? res.job : null;
					if (!job || !str(job.id)) {
						showFailure(_('The router accepted the change but did not return a job to follow. Refresh the add-ons list to check the result.'));
						return;
					}
					const final = await waitForJob(job.id, (j) => {
						if (status.isConnected) status.textContent = jobProgressText(j, busy);
					});
					if (!final || final.done !== true) {
						showFailure(_('Could not check whether the change finished. Refresh the add-ons list before trying again.'));
						return;
					}
					removeWarnings = (Array.isArray(final.warnings) ? final.warnings : []).map(str).filter(Boolean);
					if (final.ok !== true || final.result?.applied === false) {
						const prefix = installedIds.length ? _('Already installed: %s. ').format(installedIds.join(', ')) : '';
						showFailure(prefix + jobFailureText(final, _('The router did not apply this change.')));
						review.can_apply = false;
						this.busy = null;
						await this.refresh();
						confirm.disabled = true;
						return;
					}
				}
				installedIds.push(one);
			}
			/* then the OpenWrt packages it needs; a failure here leaves the add-on installed */
			let packagesNote = '';
			let packageWarnings = [];
			const feature = operation === 'install' ? FEATURE_BY_ADDON[pkg.id] : null;
			if (feature) {
				const fr = await callFeatureRetry(callFeatureReview, feature).catch(() => null);
				if (!fr || typeof fr !== 'object')
					packagesNote = _('They could not be checked.');
				else if (fr.ok === false)
					packagesNote = str(fr.reason) || _('Its OpenWrt packages could not be checked.');
				else if (fr.can_apply === true) {
					const pkgBusy = _('Installing OpenWrt packages for %s…').format(pkg.name);
					status.textContent = pkgBusy;
					const fa = await callFeatureRetry(callFeatureApply, feature, true).catch(() => null);
					const fj = fa && fa.accepted === true && str(fa.job?.id) ? await waitForJob(fa.job.id, (j) => {
						if (status.isConnected) status.textContent = jobProgressText(j, pkgBusy);
					}) : fa;
					if (fj && Array.isArray(fj.warnings))
						packageWarnings = fj.warnings.map(str).filter(Boolean);
					/* still running, or installed but the reload after it failed: not "not installed" */
					if (fj && (fj.error === 'timeout' || fj.error === 'progress' || fj.error === 'reload_failed'))
						packageWarnings.push(fj.error === 'reload_failed'
							? _('Its OpenWrt packages were installed, but the router did not reload them: %s').format(jobFailureText(fj, ''))
							: _('Its OpenWrt packages may still be installing. Refresh the add-ons list to check them.'));
					else if (!fj || fj.ok !== true)
						packagesNote = jobFailureText(fj, _('Its OpenWrt packages could not be installed.'));
				} else if (Array.isArray(fr.missing) && fr.missing.length)
					packagesNote = str(fr.reason) || _('Its OpenWrt packages cannot be installed right now.');
			}
			const routesChanged = () => beforeRoutes !== this.routeSignature();
			this.busy = null;
			await this.refresh();
			const changed = routesChanged();
			const adguard = pkg.id === 'adguard';
			const outcome = {
				title: kind === 'repair' ? _('%s repaired').format(pkg.name)
					: kind === 'remove'
					? (adguard ? _('%s integration removed').format(pkg.name) : _('%s removed').format(pkg.name))
					: (adguard ? _('%s integration installed').format(pkg.name) : _('%s installed').format(pkg.name)),
				text: kind === 'repair' ? _('The add-on was repaired on the router.')
					: kind === 'remove'
					? (adguard
						? _('The add-on files were removed. Any existing service and its settings were left unchanged.')
						: _('The add-on was removed from the router.')) +
					(removeWarnings.length ? ' ' + removeWarnings.join(' ') : '')
					: (adguard
						? _('The add-on files were installed. Open %s to install or set up the service.').format(pkg.name)
						: _('The add-on was installed on the router.')) +
					(packagesNote ? ' ' + _('Its OpenWrt packages were not installed: %s Install them later in Settings → Management.').format(packagesNote) : '') +
					(packageWarnings.length ? ' ' + packageWarnings.join(' ') : '')
			};
			this.actionOutcome = outcome;
			this.applying = false;
			this.busy = null;
			this.draw();
			this.closeReview();
			if (changed) {
				saveOutcome(outcome);
				this.refreshNavigation();
			}
			return;
		} catch (e) {
			showFailure(_('Could not apply this change. Check the router connection and try again.'));
		} finally {
			if (this.applying) {
				this.applying = false;
				this.busy = null;
				this.draw();
			}
		}
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
