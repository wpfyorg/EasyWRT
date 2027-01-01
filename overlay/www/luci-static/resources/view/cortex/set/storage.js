'use strict';
'require view';
'require cortex.set as set';

/*
 * Settings > Storage & Cloud.
 * Licensed to the public under the Apache License 2.0.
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

async function routeAllowed(path) {
	if (typeof ui == 'undefined' || !ui.menu || typeof ui.menu.load != 'function') return true;
	try {
		const tree = await ui.menu.load();
		const node = path.reduce((n, k) => n?.children?.[k], tree);
		return !!node && node.satisfied !== false;
	} catch (e) { return false; }
}

function hideCloudControls(root) {
	if (!root) return;
	const strip = () => {
		root.querySelectorAll('label.ew-location').forEach((label) => {
			const input = label.querySelector('input[value="cloud"]');
			if (input) label.remove();
		});
		root.querySelectorAll('[data-cloud]').forEach((node) => node.remove());
	};
	strip();
	if (typeof MutationObserver != 'undefined') {
		const observer = new MutationObserver(strip);
		observer.observe(root, { childList: true, subtree: true });
	}
}

return view.extend({
	async load() {
		const storageMod = await optionalModule('cortex.storage',
			(m) => typeof m.editor == 'function' && typeof m.transfer == 'function' && typeof m.styles == 'function',
			typeof storage != 'undefined' ? storage : null);
		const cloudPresent = storageMod ? !!(await optionalModule('cortex.cloud', (m) => !!m)) : false;
		let cloudMode = false;
		if (storageMod && !cloudPresent) {
			try { const state = await storageMod.status(); cloudMode = state?.mode === 'cloud'; } catch (e) {}
		}
		const jobs = [ set.useStyles(), storageMod ? Promise.resolve().then(() => storageMod.styles()).catch(() => null) : Promise.resolve(null) ];
		if (!storageMod) return Promise.all(jobs).then(() => ({ storageMod: null, cloudPresent: false, cloudMode: false, activityRoute: false, eventsRoute: false, writable: false }));
		const [ , , activityRoute, eventsRoute, writable ] = await Promise.all(jobs.concat([
			routeAllowed([ 'admin', 'settings', 'activity' ]),
			routeAllowed([ 'admin', 'status', 'logs', 'events' ]),
			typeof set.canWrite == 'function' ? set.canWrite([ 'admin', 'settings', 'storage' ]) : true
		]));
		return { storageMod, cloudPresent, cloudMode, activityRoute, eventsRoute, writable: writable !== false };
	},

	render(loaded) {
		const { storageMod, cloudPresent, cloudMode, activityRoute, eventsRoute, writable } = loaded || {};
		const canEdit = writable !== false;
		const related = (cls) => {
			const links = [];
			if (activityRoute !== false) links.push(E('a', { class: 'ew-link', href: L.url('admin/settings/activity') }, [_('DNS Activity')]));
			if (eventsRoute !== false) links.push(E('a', { class: 'ew-link', href: L.url('admin/status/logs/events') }, [_('System events')]));
			return links.length ? E('nav', { class: `ew-related ${cls}`, 'aria-label': _('Related pages') }, links) : '';
		};
		if (!storageMod)
			return E('div', { class: 'u-set ew-storage' }, [
				E('header', { class: 'ew-head' }, [ E('h2', {}, [_('Storage & Cloud')]) ]),
				E('p', { class: 'u-muted' }, [_('Log storage is not available on this router.')])
			]);
		const editor = cloudMode && !cloudPresent ? null : storageMod.editor(null, false, { readonly: !canEdit });
		if (editor && !cloudPresent) hideCloudControls(editor);
		return E('div', { class: 'u-set ew-storage' }, [
			E('header', { class: 'ew-head' }, [
				E('h2', {}, [_('Storage & Cloud')]),
				related('ew-related-top')
			]),
			canEdit ? '' : (typeof set.readOnlyNote == 'function' ? set.readOnlyNote() : ''),
			cloudPresent && typeof storageMod.history == 'function' ? storageMod.history({ readonly: !canEdit }) : '',
			editor || E('p', { class: 'u-muted' }, [
				_('Cloud storage controls require the Cloud module. Existing storage settings are kept.'),
				' ',
				E('a', { href: L.url('admin/settings/addons') }, [_('Open Add-ons')])
			]),
			storageMod.transfer({ readonly: !canEdit }),
			related('ew-related-bottom')
		]);
	},
	handleSaveApply: null, handleSave: null, handleReset: null
});
