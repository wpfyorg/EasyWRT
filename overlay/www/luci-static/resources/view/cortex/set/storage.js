'use strict';
'require view';
'require cortex.storage as storage';
'require cortex.set as set';

/*
 * Settings > Log Storage.
 * Licensed to the public under the Apache License 2.0.
 */

const related = (cls) => E('nav', { class: `ew-related ${cls}`, 'aria-label': _('Related pages') }, [
	E('a', { class: 'ew-link', href: L.url('admin/settings/activity') }, [_('DNS Activity')]),
	E('a', { class: 'ew-link', href: L.url('admin/status/logs/events') }, [_('System events')])
]);

return view.extend({
	load() { return Promise.all([set.useStyles(), storage.styles()]); },
	render() {
		return E('div', { class: 'u-set ew-storage' }, [
			E('header', { class: 'ew-head' }, [
				E('h2', {}, [_('DNS history')]),
				related('ew-related-top')
			]),
			storage.editor(),
			storage.transfer(),
			related('ew-related-bottom')
		]);
	},
	handleSaveApply: null, handleSave: null, handleReset: null
});
