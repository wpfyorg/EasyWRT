const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

const source = fs.readFileSync('overlay/www/luci-static/resources/view/cortex/set/management.js', 'utf8');
const flush = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise(setImmediate); };

function inventory(mode = 'core', packages) {
	const installed = { wifi: mode === 'wifi' || mode === 'multiap', multiap: mode === 'multiap' };
	return {
		mode,
		capabilities: {},
		packages: packages || [
			{ id: 'wifi', name: 'Wi-Fi', installed: installed.wifi },
			{ id: 'multiap', name: 'Multi AP', installed: installed.multiap }
		]
	};
}

function review(overrides = {}) {
	return Object.assign({
		ok: true, current: 'router', target: 'single', items: [], install_ids: [], remove_ids: [],
		blockers: [], warnings: [], can_apply: true, reason: null, operation: 'mode'
	}, overrides);
}

async function makeHarness(opts = {}) {
	const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://router.test/management', runScripts: 'outside-only' });
	const { document } = window;
	window.HTMLElement.prototype.scrollIntoView = () => {};
	window.String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };
	function E(tag, attrs, children = []) {
		const el = document.createElement(tag);
		for (const [key, val] of Object.entries(attrs || {})) {
			if (typeof val === 'function') el.addEventListener(key, val);
			else if (val != null && val !== false) {
				el.setAttribute(key, val === true ? '' : val);
				if (key === 'checked' || key === 'disabled' || key === 'selected') el[key] = val !== false && val != null;
			}
		}
		const add = (item) => {
			if (item == null || item === false) return;
			if (Array.isArray(item)) return item.forEach(add);
			if (item instanceof window.Node) return el.appendChild(item);
			el.appendChild(document.createTextNode(String(item)));
		};
		add(children);
		return el;
	}
	const calls = { inventory: 0, mode_review: [], mode_apply: [], job_status: [] };
	const menuFlushes = [];
	const handlers = opts.handlers || {};
	const missingRpc = new Set(opts.missingRpc || []);
	let inv = opts.inventory === undefined ? inventory('core') : opts.inventory;
	const menuTree = opts.menuTree || { children: { admin: { children: { settings: { children: {
		management: { satisfied: true, readonly: opts.readOnly === true },
		onboarding: { satisfied: opts.onboardingSatisfied !== false, readonly: opts.onboardingReadonly === true },
		wifi: { satisfied: true, readonly: false }
	} } } } } };
	const modal = document.createElement('dialog');
	const env = {
		E, _: (s) => s, view: { extend: (x) => x },
		rpc: {
			declare: ({ object, method, params }) => {
				if (method === 'set_settings') return async (enabled) => ({ enabled });
				if (object === 'easywrt' && method === 'dependencies') return async () => ({});
				if (object === 'easywrt.update') return async () => null;
				if (object === 'easywrt.addons') {
					if (method === 'inventory') return async () => {
						calls.inventory++;
						if (handlers.inventory) return handlers.inventory(inv, calls.inventory);
						return inv;
					};
					if (method === 'mode_review') return missingRpc.has('mode_review') ? null : async (...args) => {
						calls.mode_review.push(args);
						if (handlers.mode_review) return handlers.mode_review(...args);
						return review({ target: args[0] });
					};
					if (method === 'mode_apply') return missingRpc.has('mode_apply') ? null : async (...args) => {
						calls.mode_apply.push(args);
						if (handlers.mode_apply) return handlers.mode_apply(...args);
						return { ok: false, error: 'unavailable', reason: 'Not available.' };
					};
					if (method === 'job_status') return missingRpc.has('job_status') ? null : async (...args) => {
						assert.equal(JSON.stringify(params), JSON.stringify([ 'id' ]));
						calls.job_status.push(args);
						if (handlers.job_status) return handlers.job_status(...args);
						return { ok: false, error: 'missing', reason: 'No job status.' };
					};
				}
				return async () => null;
			},
			getSessionID: () => 'test-session'
		},
		ui: {
			addNotification: (_, node) => document.body.append(node),
			showModal: (title, children) => { modal.replaceChildren(title, ...children); document.body.append(modal); },
			hideModal: () => modal.remove(),
			menu: { load: async () => menuTree, flushCache: () => menuFlushes.push(1) }
		},
		baseclass: { extend: (x) => x.__init__ ? Object.assign(function (...args) { x.__init__.apply(this, args); }, { prototype: x }) : x },
		dom: { content: (el, children) => el.replaceChildren(...[children].flat()) },
		data: {
			icon: () => '', store: () => null, fmtBytes: (n) => `${n} B`,
			loadCss: async () => {}, useStyles: async () => {}, loadOpt: async () => [],
			info: async () => ({ memory: { total: 100, available: 40 }, root: { total: 4, avail: 1 } }),
			board: async () => ({ model: 'Test Router' }), isp: async () => null
		},
		uci: { load: async () => null, unload: () => {}, sections: () => [], get: () => null },
		L: { env: { cgi_base: '/cgi-bin' }, resolveDefault: (p, fallback) => p.catch(() => fallback), url: (s) => '/' + s,
			toArray: (v) => v == null ? [] : Array.isArray(v) ? v : [ v ] },
		requestAnimationFrame: (fn) => window.queueMicrotask(fn)
	};
	const load = (name) => window.Function(...Object.keys(env), fs.readFileSync(`overlay/www/luci-static/resources/${name}.js`, 'utf8'))(...Object.values(env));
	env.set = load('cortex/set');
	const view = load('view/cortex/set/management');
	if (opts.jobPollMs != null) view.jobPollMs = opts.jobPollMs;
	if (opts.jobTimeoutMs != null) view.jobTimeoutMs = opts.jobTimeoutMs;
	const loaded = await view.load();
	const root = view.render(loaded);
	document.body.append(root);
	await flush();
	const section = () => root.querySelector('[data-sec="network"]');
	const radio = (value) => section().querySelector(`input[name="mgmt-mode"][value="${value}"]`);
	const button = (text, scope = section()) => [...scope.querySelectorAll('button')].find((b) => b.textContent.includes(text));
	const setInventory = (next) => { inv = next; };
	return { window, document, view, root, section, radio, button, calls, setInventory, menuFlushes, modal };
}

test('Management shows the installed mode and states that mode changes only affect panel packages', async () => {
	for (const [ mode, label ] of [ [ 'core', 'Router only' ], [ 'wifi', 'Single AP' ], [ 'multiap', 'Multi AP' ] ]) {
		const h = await makeHarness({ inventory: inventory(mode) });
		const sec = h.section();
		assert.ok(sec);
		assert.match(sec.textContent, new RegExp(`Current mode\\s*${label}`));
		assert.match(sec.textContent, /Mode changes install or remove panel packages\. They do not change your Wi-Fi, network or firewall settings\./);
		assert.ok(h.root.querySelector('[data-sec="controls"] a[href="/admin/settings/onboarding"]'));
		assert.equal(h.calls.mode_review.length, 0);
		assert.equal(h.calls.mode_apply.length, 0);
	}
});

test('read-only or restricted sessions see the current mode but no mutation actions', async () => {
	for (const opts of [ { readOnly: true }, { onboardingReadonly: true }, { onboardingSatisfied: false } ]) {
		const h = await makeHarness({ inventory: inventory('wifi'), ...opts });
		const sec = h.section();
		assert.match(sec.textContent, /Current mode\s*Single AP/);
		assert.match(sec.textContent, /Changing the mode requires administrator write access\./);
		assert.equal(sec.querySelector('input[name="mgmt-mode"]'), null);
		assert.equal(sec.querySelector('[data-mode-action]'), null);
		assert.equal(sec.querySelector('button'), null);
		assert.equal(h.calls.mode_review.length, 0);
		assert.equal(h.calls.mode_apply.length, 0);
	}
});

test('adding packages reviews installs first and only applies after explicit confirmation', async () => {
	const h = await makeHarness({
		inventory: inventory('core'),
		handlers: {
			mode_review: (mode) => {
				assert.equal(mode, 'single');
				return review({ current: 'router', target: 'single',
					items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: 'Adds local Wi-Fi settings.' },
						{ id: 'speedtest', name: 'Speed Test', action: 'keep', reason: 'Already installed.' } ],
					install_ids: [ 'wifi' ] });
			},
			mode_apply: (mode, confirm) => {
				assert.equal(mode, 'single');
				assert.equal(confirm, true);
				h.setInventory(inventory('wifi'));
				return { ok: true, mode: 'single', applied: [ 'wifi' ] };
			}
		}
	});
	assert.match(h.section().textContent, /Current mode\s*Router only/);
	assert.equal(h.radio('router').checked, true);
	h.radio('single').click();
	await flush();
	assert.equal(h.radio('single').checked, true);
	assert.equal(h.document.activeElement, h.radio('single'));
	assert.doesNotMatch(h.section().textContent, /This is the current mode/);
	assert.equal(h.button('Review changes').disabled, false);

	h.button('Review changes').click();
	await flush();
	assert.deepEqual(h.calls.mode_review, [ [ 'single' ] ]);
	assert.equal(h.calls.mode_apply.length, 0, 'review never applies automatically');
	const sec = h.section();
	assert.match(sec.textContent, /Review change to Single AP/);
	assert.match(sec.textContent, /Adds functionality/);
	assert.match(sec.textContent, /Wi-Fi/);
	assert.match(sec.textContent, /Will be installed/);
	assert.match(sec.textContent, /Adds local Wi-Fi settings\./);
	assert.match(sec.textContent, /Kept/);
	assert.doesNotMatch(sec.textContent, /Removes functionality/);
	assert.equal(h.document.activeElement, sec.querySelector('[data-mode-review-heading]'));
	const confirm = h.button('Install packages and change to Single AP');
	assert.ok(confirm);
	assert.equal(confirm.disabled, false);

	confirm.click();
	await flush(6);
	assert.deepEqual(h.calls.mode_apply, [ [ 'single', true ] ]);
	assert.equal(h.calls.inventory, 2);
	assert.match(h.section().textContent, /Current mode\s*Single AP/);
	assert.match(h.section().textContent, /Mode changed to Single AP\./);
	assert.equal(h.document.activeElement.getAttribute('role'), 'status');
	assert.equal(h.radio('single').checked, true);
	assert.equal(h.button('Review changes').disabled, true);
	assert.match(h.section().textContent, /This is the current mode/);
});

test('removing a mode shows removals and preservation text, and cancel returns focus to review', async () => {
	const h = await makeHarness({
		inventory: inventory('multiap'),
		handlers: {
			mode_review: (mode) => {
				assert.equal(mode, 'router');
				return review({ current: 'multiap', target: 'router',
					items: [
						{ id: 'multiap', name: 'Multi AP', action: 'remove', reason: 'Removes access point management.' },
						{ id: 'wifi', name: 'Wi-Fi', action: 'remove', reason: 'Removes local Wi-Fi settings.' }
					],
					remove_ids: [ 'multiap', 'wifi' ] });
			}
		}
	});
	h.radio('router').click();
	await flush();
	h.button('Review changes').click();
	await flush();
	const sec = h.section();
	assert.match(sec.textContent, /Review change to Router only/);
	assert.match(sec.textContent, /Removes functionality/);
	assert.match(sec.textContent, /Multi AP/);
	assert.match(sec.textContent, /Wi-Fi/);
	assert.match(sec.textContent, /Will be removed/);
	assert.match(sec.textContent, /Your Wi-Fi, network and firewall settings are kept\. Access points keep their last applied networks and are not reset\./);
	assert.doesNotMatch(sec.textContent, /Adds functionality/);
	const confirm = h.button('Remove packages and change to Router only');
	assert.ok(confirm);
	assert.equal(confirm.disabled, false);

	h.button('Cancel').click();
	await flush();
	assert.equal(h.section().querySelector('[data-mode-review]'), null);
	assert.equal(h.document.activeElement, h.button('Review changes'));
	assert.equal(h.calls.mode_apply.length, 0);
});

test('blocked reviews show backend blockers and warnings and disable confirm', async () => {
	const h = await makeHarness({
		inventory: inventory('core'),
		handlers: {
			mode_review: () => review({ current: 'router', target: 'multiap',
				items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: '' } ],
				install_ids: [ 'wifi' ],
				blockers: [ 'An update is in progress.', 'Not enough free space on /overlay.' ],
				warnings: [ 'Existing Wi-Fi settings stay as they are.' ],
				can_apply: false, reason: 'Wait for the current operation to finish.' })
		}
	});
	h.radio('multiap').click();
	await flush();
	h.button('Review changes').click();
	await flush();
	const sec = h.section();
	assert.match(sec.textContent, /This change is blocked/);
	assert.match(sec.textContent, /An update is in progress\./);
	assert.match(sec.textContent, /Not enough free space on \/overlay\./);
	assert.match(sec.textContent, /Wait for the current operation to finish\./);
	assert.match(sec.textContent, /Existing Wi-Fi settings stay as they are\./);
	const confirm = sec.querySelector('[data-mode-action="confirm"]');
	assert.ok(confirm);
	assert.match(confirm.textContent, /change to Multi AP/);
	assert.equal(confirm.disabled, true);
	assert.equal(h.document.activeElement.getAttribute('role'), 'alert');
	confirm.click();
	await flush();
	await h.view.applyMode();
	assert.equal(h.calls.mode_apply.length, 0);
});

test('review errors and missing responses are reported honestly without enabling apply', async () => {
	let fail = true;
	const h = await makeHarness({
		inventory: inventory('core'),
		handlers: {
			mode_review: (mode) => {
				if (fail) throw new Error('rpc offline');
				return review({ target: mode, items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: '' } ], install_ids: [ 'wifi' ] });
			}
		}
	});
	h.radio('single').click();
	await flush();
	h.button('Review changes').click();
	await flush();
	let sec = h.section();
	assert.match(sec.textContent, /Could not check what will change\. Check the router connection and try again\./);
	assert.equal(h.button('Install packages and change to Single AP'), undefined);
	assert.equal(h.document.activeElement.getAttribute('role'), 'alert');
	fail = false;
	h.button('Review changes').click();
	await flush();
	sec = h.section();
	assert.match(sec.textContent, /Review change to Single AP/);
	assert.ok(h.button('Install packages and change to Single AP'));
});

test('failed apply refreshes inventory and reports the failure without claiming success', async () => {
	const h = await makeHarness({
		inventory: inventory('core'),
		handlers: {
			mode_review: () => review({ target: 'single',
				items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: '' } ], install_ids: [ 'wifi' ] }),
			mode_apply: () => ({ ok: false, error: 'install_failed', reason: 'The Wi-Fi package could not be installed.',
				blockers: [ 'Not enough free space on /overlay.' ], warnings: [ 'The Wi-Fi package may be partly installed.' ],
				mode: 'router', applied: [] })
		}
	});
	h.radio('single').click();
	await flush();
	h.button('Review changes').click();
	await flush();
	h.button('Install packages and change to Single AP').click();
	await flush(6);
	const sec = h.section();
	assert.match(sec.textContent, /Mode change did not finish/);
	assert.match(sec.textContent, /The Wi-Fi package could not be installed\./);
	assert.match(sec.textContent, /Not enough free space on \/overlay\./);
	assert.match(sec.textContent, /The Wi-Fi package may be partly installed\./);
	assert.match(sec.textContent, /The current mode below reflects what is installed now\./);
	assert.match(sec.textContent, /Current mode\s*Router only/);
	assert.doesNotMatch(sec.textContent, /Mode changed to/);
	assert.equal(h.calls.inventory, 2);
	assert.equal(h.document.activeElement.getAttribute('role'), 'alert');
});

test('partial apply reports changed packages and shows the inventory mode that is actually installed', async () => {
	const h = await makeHarness({
		inventory: inventory('core'),
		handlers: {
			mode_review: () => review({ target: 'multiap',
				items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: '' },
					{ id: 'multiap', name: 'Multi AP', action: 'install', reason: '' } ],
				install_ids: [ 'wifi', 'multiap' ] }),
			mode_apply: () => {
				h.setInventory(inventory('wifi'));
				return { ok: false, error: 'install_failed', reason: 'The Multi AP package could not be installed.', applied: [ 'wifi' ] };
			}
		}
	});
	h.radio('multiap').click();
	await flush();
	h.button('Review changes').click();
	await flush();
	h.button('Install packages and change to Multi AP').click();
	await flush(6);
	const sec = h.section();
	assert.match(sec.textContent, /Mode change did not finish/);
	assert.match(sec.textContent, /The Multi AP package could not be installed\./);
	assert.match(sec.textContent, /Some packages may have changed\. The current mode below reflects what is installed now\./);
	assert.match(sec.textContent, /Current mode\s*Single AP/);
	assert.doesNotMatch(sec.textContent, /Mode changed to/);
	assert.equal(h.calls.inventory, 2);
});

test('apply transport errors are shown honestly and inventory is refreshed', async () => {
	const h = await makeHarness({
		inventory: inventory('core'),
		handlers: {
			mode_review: () => review({ target: 'single',
				items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: '' } ], install_ids: [ 'wifi' ] }),
			mode_apply: () => { throw new Error('rpc offline'); }
		}
	});
	h.radio('single').click();
	await flush();
	h.button('Review changes').click();
	await flush();
	h.button('Install packages and change to Single AP').click();
	await flush(6);
	const sec = h.section();
	assert.match(sec.textContent, /Could not reach the router\. Check the connection and try again\./);
	assert.match(sec.textContent, /Current mode\s*Router only/);
	assert.doesNotMatch(sec.textContent, /Mode changed to/);
	assert.equal(h.calls.inventory, 2);
});

test('successful apply reports success honestly when the follow-up inventory refresh fails', async () => {
	const h = await makeHarness({
		inventory: inventory('core'),
		handlers: {
			inventory: (inv, n) => {
				if (n > 1) throw new Error('rpc offline');
				return inv;
			},
			mode_review: () => review({ target: 'single',
				items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: '' } ], install_ids: [ 'wifi' ] }),
			mode_apply: () => ({ ok: true, mode: 'single', applied: [ 'wifi' ] })
		}
	});
	h.radio('single').click();
	await flush();
	h.button('Review changes').click();
	await flush();
	h.button('Install packages and change to Single AP').click();
	await flush(6);
	const sec = h.section();
	assert.match(sec.textContent, /Mode changed to Single AP\. Reload the page to check the installed mode\./);
	assert.match(sec.textContent, /Installed mode could not be checked/);
	assert.doesNotMatch(sec.textContent, /Current mode/);
	assert.doesNotMatch(sec.textContent, /Mode changed to Router only/);
});

test('apply success that leaves the installed mode unchanged is reported as not finished', async () => {
	const h = await makeHarness({
		inventory: inventory('core'),
		handlers: {
			mode_review: () => review({ target: 'single',
				items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: '' } ], install_ids: [ 'wifi' ] }),
			mode_apply: () => ({ ok: true, mode: 'single', applied: [] })
		}
	});
	h.radio('single').click();
	await flush();
	h.button('Review changes').click();
	await flush();
	h.button('Install packages and change to Single AP').click();
	await flush(6);
	const sec = h.section();
	assert.match(sec.textContent, /The router reported a change, but the installed mode is still Router only\./);
	assert.match(sec.textContent, /Current mode\s*Router only/);
	assert.doesNotMatch(sec.textContent, /Mode changed to Single AP\./);
});

test('inventory failure shows an honest error and Try again recovers', async () => {
	let fail = true;
	const h = await makeHarness({
		handlers: {
			inventory: (inv) => {
				if (fail) throw new Error('rpc offline');
				return inventory('wifi');
			}
		}
	});
	let sec = h.section();
	assert.match(sec.textContent, /Installed mode could not be checked/);
	assert.match(sec.textContent, /Reload the page or try again before changing the network setup\./);
	assert.equal(sec.querySelector('input[name="mgmt-mode"]'), null);
	assert.equal(sec.querySelector('[data-mode-action]'), null);
	assert.equal(h.document.activeElement.getAttribute('role'), 'alert');
	fail = false;
	h.button('Try again').click();
	await flush(6);
	sec = h.section();
	assert.match(sec.textContent, /Current mode\s*Single AP/);
	assert.ok(sec.querySelector('input[name="mgmt-mode"]'));
	assert.equal(h.document.activeElement, h.radio('single'));
});

test('review loading disables choices and reports a checking state', async () => {
	let resolveReview;
	const pending = new Promise((resolve) => { resolveReview = resolve; });
	const h = await makeHarness({
		inventory: inventory('core'),
		handlers: { mode_review: () => pending }
	});
	h.radio('single').click();
	await flush();
	h.button('Review changes').click();
	await flush();
	let sec = h.section();
	assert.match(sec.textContent, /Checking what will change…/);
	assert.equal(h.radio('router').disabled, true);
	assert.equal(h.radio('single').disabled, true);
	assert.equal(h.button('Checking…').disabled, true);
	resolveReview(review({ target: 'single', items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: '' } ], install_ids: [ 'wifi' ] }));
	await flush(6);
	sec = h.section();
	assert.match(sec.textContent, /Review change to Single AP/);
	assert.equal(h.radio('router').disabled, false);
	assert.equal(h.radio('single').disabled, false);
});

test('review with no blockers but can_apply false shows the backend reason and disabled confirm', async () => {
	const h = await makeHarness({
		inventory: inventory('core'),
		handlers: {
			mode_review: () => review({ target: 'single', can_apply: false, reason: 'This transition is not supported on this router.' })
		}
	});
	h.radio('single').click();
	await flush();
	h.button('Review changes').click();
	await flush();
	const sec = h.section();
	assert.match(sec.textContent, /This transition is not supported on this router\./);
	const confirm = h.button('Apply changes and change to Single AP');
	assert.ok(confirm);
	assert.equal(confirm.disabled, true);
});

test('missing mode RPCs are reported honestly instead of faking a plan or success', async () => {
	const reviewMissing = await makeHarness({ inventory: inventory('core'), missingRpc: [ 'mode_review' ] });
	reviewMissing.radio('single').click();
	await flush();
	reviewMissing.button('Review changes').click();
	await flush();
	assert.match(reviewMissing.section().textContent, /Mode changes are not available on this router\./);
	assert.equal(reviewMissing.section().querySelector('[data-mode-action="confirm"]'), null);
	assert.equal(reviewMissing.document.activeElement.getAttribute('role'), 'alert');

	const applyMissing = await makeHarness({
		inventory: inventory('core'), missingRpc: [ 'mode_apply' ],
		handlers: { mode_review: () => review({ target: 'single', items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: '' } ], install_ids: [ 'wifi' ] }) }
	});
	applyMissing.radio('single').click();
	await flush();
	applyMissing.button('Review changes').click();
	await flush();
	applyMissing.button('Install packages and change to Single AP').click();
	await flush(6);
	const sec = applyMissing.section();
	assert.match(sec.textContent, /Mode change did not finish/);
	assert.match(sec.textContent, /Mode changes are not available on this router\./);
	assert.match(sec.textContent, /Current mode\s*Router only/);
	assert.doesNotMatch(sec.textContent, /Mode changed to/);
});


test('detached mode apply polls job progress, refreshes inventory and menu cache, then reports success', async () => {
	let polls = 0;
	const h = await makeHarness({
		inventory: inventory('core'),
		jobPollMs: 1,
		handlers: {
			mode_review: () => review({ target: 'single',
				items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: '' } ], install_ids: [ 'wifi' ] }),
			mode_apply: () => ({ ok: true, accepted: true, job: { id: 'job-1', done: false, message: 'Installing Wi-Fi', steps: [] } }),
			job_status: (id) => {
				assert.equal(id, 'job-1');
				polls++;
				if (polls === 1)
					return { ok: true, job: { id, done: false, progress: 'Installing packages', steps: [] } };
				h.setInventory(inventory('wifi'));
				return { ok: true, job: { id, done: true, ok: true, mode: 'single', results: [ { id: 'wifi', action: 'install', ok: true } ] } };
			}
		}
	});
	h.radio('single').click();
	await flush();
	h.button('Review changes').click();
	await flush();
	h.button('Install packages and change to Single AP').click();
	await flush(4);
	await new Promise((r) => setTimeout(r, 20));
	await flush(6);
	const sec = h.section();
	assert.deepEqual(h.calls.mode_apply, [ [ 'single', true ] ]);
	assert.ok(h.calls.job_status.length >= 2);
	assert.equal(h.calls.inventory, 2);
	assert.equal(h.menuFlushes.length, 1);
	assert.match(sec.textContent, /Current mode\s*Single AP/);
	assert.match(sec.textContent, /Mode changed to Single AP\./);
});

test('detached job partial failure lists completed steps and keeps the refreshed installed mode', async () => {
	const h = await makeHarness({
		inventory: inventory('core'),
		jobPollMs: 1,
		handlers: {
			mode_review: () => review({ target: 'multiap',
				items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: '' },
					{ id: 'multiap', name: 'Multi AP', action: 'install', reason: '' } ],
				install_ids: [ 'wifi', 'multiap' ] }),
			mode_apply: () => ({ ok: true, accepted: true, job: { id: 'job-2', done: false, steps: [] } }),
			job_status: () => {
				h.setInventory(inventory('wifi'));
				return { ok: true, job: { id: 'job-2', done: true, ok: false, reason: 'The Multi AP package could not be installed.',
					results: [ { id: 'wifi', action: 'install', ok: true }, { id: 'multiap', action: 'install', ok: false, error: 'The Multi AP package could not be installed.' } ] } };
			}
		}
	});
	h.radio('multiap').click();
	await flush();
	h.button('Review changes').click();
	await flush();
	h.button('Install packages and change to Multi AP').click();
	await flush(10);
	const sec = h.section();
	assert.match(sec.textContent, /Mode change did not finish/);
	assert.match(sec.textContent, /Completed: Wi-Fi installed\./);
	assert.match(sec.textContent, /The Multi AP package could not be installed\./);
	assert.match(sec.textContent, /Current mode\s*Single AP/);
	assert.doesNotMatch(sec.textContent, /Mode changed to/);
	assert.equal(h.calls.inventory, 2);
	assert.equal(h.menuFlushes.length, 1);
});

test('legacy partial mode apply derives completed steps from results', async () => {
	const h = await makeHarness({
		inventory: inventory('core'),
		handlers: {
			mode_review: () => review({ target: 'multiap',
				items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: '' },
					{ id: 'multiap', name: 'Multi AP', action: 'install', reason: '' } ],
				install_ids: [ 'wifi', 'multiap' ] }),
			mode_apply: () => {
				h.setInventory(inventory('wifi'));
				return { ok: false, error: 'postcondition_failed', reason: 'Multi AP did not install correctly.',
					applied: false, results: [ { id: 'wifi', action: 'install', ok: true }, { id: 'multiap', action: 'install', ok: false } ] };
			}
		}
	});
	h.radio('multiap').click();
	await flush();
	h.button('Review changes').click();
	await flush();
	h.button('Install packages and change to Multi AP').click();
	await flush(8);
	const sec = h.section();
	assert.match(sec.textContent, /Completed: Wi-Fi installed\./);
	assert.match(sec.textContent, /Some packages may have changed\. The current mode below reflects what is installed now\./);
	assert.match(sec.textContent, /Current mode\s*Single AP/);
});

test('detached job status missing, error or timeout never reports success', async () => {
	for (const [ name, opts ] of [
		[ 'missing', { missingRpc: [ 'job_status' ] } ],
		[ 'error', { jobPollMs: 1, handlers: { job_status: () => { throw new Error('rpc offline'); } } } ],
		[ 'timeout', { jobPollMs: 1, jobTimeoutMs: 0, handlers: { job_status: () => ({ ok: true, job: { id: 'j', done: false, steps: [] } }) } } ]
	]) {
		const h = await makeHarness({
			inventory: inventory('core'),
			...opts,
			handlers: {
				mode_review: () => review({ target: 'single',
					items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: '' } ], install_ids: [ 'wifi' ] }),
				mode_apply: () => ({ ok: true, accepted: true, job: { id: 'j', done: false, steps: [] } }),
				...(opts.handlers || {})
			}
		});
		h.radio('single').click();
		await flush();
		h.button('Review changes').click();
		await flush();
		h.button('Install packages and change to Single AP').click();
		await flush(10);
		await new Promise((r) => setTimeout(r, 20));
		await flush();
		const sec = h.section();
		assert.match(sec.textContent, /Mode change did not finish/, name);
		assert.doesNotMatch(sec.textContent, /Mode changed to/, name);
		assert.match(sec.textContent, /Current mode\s*Router only/, name);
		assert.equal(h.calls.inventory, 2, name);
	}
});

test('successful mode apply verifies refreshed route permissions and warns when the new route is unavailable', async () => {
	const menuTree = { children: { admin: { children: { settings: { children: {
		management: { satisfied: true, readonly: false },
		onboarding: { satisfied: true, readonly: false },
		wifi: { satisfied: false, readonly: false }
	} } } } } };
	const inv = inventory('wifi');
	inv.packages[0].route = 'admin/settings/wifi';
	const h = await makeHarness({
		inventory: inventory('core'),
		menuTree,
		handlers: {
			mode_review: () => review({ target: 'single',
				items: [ { id: 'wifi', name: 'Wi-Fi', action: 'install', reason: '' } ], install_ids: [ 'wifi' ] }),
			mode_apply: () => {
				h.setInventory(inv);
				return { ok: true, mode: 'single', applied: [ 'wifi' ] };
			}
		}
	});
	h.radio('single').click();
	await flush();
	h.button('Review changes').click();
	await flush();
	h.button('Install packages and change to Single AP').click();
	await flush(8);
	const sec = h.section();
	assert.equal(h.menuFlushes.length, 1);
	assert.match(sec.textContent, /Mode changed to Single AP\./);
	assert.match(sec.textContent, /Single AP settings are not available for this session after the change\./);
});
