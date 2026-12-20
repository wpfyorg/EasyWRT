'use strict';
'require view';
'require cortex.storage as storage';
'require cortex.set as set';

return view.extend({
	load() { return Promise.all([set.useStyles(), storage.status()]); },
	render([, state]) {
		return E('div', { class: 'u-set u-ov' }, [
			set.box(_('DNS history'), 'hard-drive', storage.editor(state, false), [
				[_('View DNS activity'), L.url('admin/settings/activity')],
				[_('View system events'), L.url('admin/status/logs/events')]
			]),
			set.box(_('Export or view DNS history'), 'download', storage.transfer())
		]);
	},
	handleSaveApply: null, handleSave: null, handleReset: null
});
