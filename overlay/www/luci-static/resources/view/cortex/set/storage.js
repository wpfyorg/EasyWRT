'use strict';
'require view';
'require cortex.storage as storage';
'require cortex.set as set';

return view.extend({
	load() { return Promise.all([set.useStyles(), storage.status()]); },
	render([, state]) {
		return E('div', { class: 'u-set u-ov' }, [
			set.box(_('DNS history'), null, storage.editor(state, false)),
			...(state?.mode ? [set.box(_('USB volumes'), null, E('div', { id: 'usb' }, [storage.usb(state)]))] : []),
			...(state?.mode === 'online' ? [set.box(_('Manual upload'), null, storage.online())] : []),
			set.box(_('Local files'), null, storage.transfer())
		]);
	},
	handleSaveApply: null, handleSave: null, handleReset: null
});
