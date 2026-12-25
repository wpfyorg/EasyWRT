// rpcd ucode plugin: object "easywrt.timeline", recent local events.
'use strict';

import { snapshot } from 'cortex.timeline';

const methods = {
	events: {
		call: function() {
			return snapshot();
		}
	}
};

return { 'easywrt.timeline': methods };
