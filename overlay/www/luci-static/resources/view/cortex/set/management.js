'use strict';
'require view';
'require uci';
'require ui';
'require rpc';
'require cortex.data as data';
'require cortex.set as set';

/* Settings > Management.
 * Licensed to the public under the Apache License 2.0.
 */

const dependencies = rpc.declare({ object: 'easywrt', method: 'dependencies', expect: { missing: {} } });
const callIspSet = rpc.declare({ object: 'cortex.isp', method: 'set_settings', params: [ 'enabled' ], expect: { '': {} } });
const callUpdateStatus = rpc.declare({ object: 'easywrt.update', method: 'status' });
const callUpdateCheck = rpc.declare({ object: 'easywrt.update', method: 'check' });
const callUpdateInstall = rpc.declare({ object: 'easywrt.update', method: 'install' });
const callUpdateAuto = rpc.declare({ object: 'easywrt.update', method: 'set_auto', params: [ 'enabled' ] });

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), set.loadOpt([ 'system', 'luci', 'dropbear' ]), set.timezones(), set.countries(), data.info(), data.board(), data.isp(null), L.resolveDefault(dependencies(), {}), L.resolveDefault(callUpdateStatus(), null) ]);
	},

	render([ , , zones, cl, info, board, isp, missing, updateStatus ]) {
		this.missing = missing;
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
			E('div', { class: 'u-mgmt-title' }, [ E('h2', {}, [ _('Management') ]), this.board.model ? E('span', {}, [ this.board.model ]) : '' ]),
			E('div', { class: 'u-mgmt-grid' }, [
				E('div', { class: 'u-mgmt-settings' }, [
					E('section', { 'data-sec': 'password' }, [
						E('div', { class: 'u-mgmt-line' }, [ E('h2', {}, [ _('Administrator password') ]), this.pwToggle ]),
						this.warning || '', this.pw
					]),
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
		if (!open) this.clearPassword();
		this.pw.hidden = !open;
		this.pwToggle.setAttribute('aria-expanded', String(open));
		this.pwToggle.textContent = open ? _('Cancel') : this.warning ? _('Set Password') : _('Change Password');
	},

	jump() {
		if (location.hash == '#password') {
			this.showPassword(true);
			this.root.scrollIntoView({ block: 'start' });
			this.pw.querySelector('input').focus({ preventScroll: true });
			return;
		}

		const id = { '#backups': 'backups', '#maintenance': 'controls', '#updates': 'updates' }[location.hash];
		if (!this.pw.hidden && (id || !this.warning)) {
			this.showPassword(false);
			if (!id) this.pwToggle.focus();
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
		const sys = uci.sections('system', 'system')[0] || {};
		const ntp = uci.get('system', 'ntp') || {};
		const f = new set.Form();
		const zn = Object.keys(this.zones).sort();
		/* the WiFi country of every radio and the LuCI language. Radios that
		 * disagree show '*' until a country is picked, which then goes to all */
		const radios = uci.sections('wireless', 'wifi-device');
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

		const general = set.editor({
			flat: true, title: _('Router settings'), savingLabel: _('Saving…'),
			form: f,
			back: () => { [ 'system', 'dropbear', 'luci', 'wireless' ].forEach((c) => uci.unload(c)); Promise.all([ uci.load('system'), set.quiet(uci.load('dropbear'), null),
				set.quiet(uci.load('luci'), null), set.quiet(uci.load('wireless'), null) ]).then(() => general.replaceWith(this.general())); },
			save: (v) => {
				const sid = sys['.name'];

				set.put('system', sid, 'hostname', v.hostname);

				if (v.country != null && v.country != cc)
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
		const names = { live: _('Live traffic stream'), clients: _('Client identification'), activity: _('Traffic accounting'),
			history: _('Historical throughput'), measurements: _('Speed tests and latency'), channels: _('Channel AI') };
		const rows = Object.entries(names).map(([id, name]) => {
			const absent = this.missing[id];
			const text = !Array.isArray(absent) ? _('Unknown') : absent.length ? _('Missing: %s').format(absent.join(', ')) : _('Installed');
			return E('div', { class: 'u-mgmt-line' }, [
				E('span', {}, [ name ]), E('span', { class: Array.isArray(absent) && absent.length ? 'u-warn' : 'u-muted' }, [ text ])
			]);
		});
		rows.push(E('p', {}, [ _('Installed packages may still need a running service or compatible radio. History requires accounting and interface statistics.') ]));
		if (Object.values(this.missing).some(list => Array.isArray(list) && list.length))
			rows.push(E('p', { class: 'u-warn' }, [ _('Restart the router after installing missing packages.') ]));
		rows.push(E('a', { class: 'u-link', href: L.url('admin/system/package-manager') }, [ _('Manage software') ]));
		return set.box(_('Feature dependencies'), null, rows, null, 'easywrt-features');
	},

	/*
	 * Backup Files: Download streams LuCI's configuration archive
	 * (cgi-backup, as System › Backup / Flash Firmware does); Restore goes to
	 * LuCI's restore, which checks the archive and asks before it reboots.
	 * OpenWrt keeps no automatic backups.
	 */
	backups() {
		const download = (ev) => {
			const form = E('form', { 'method': 'post', 'action': `${L.env.cgi_base}/cgi-backup`, 'enctype': 'application/x-www-form-urlencoded' },
				E('input', { 'type': 'hidden', 'name': 'sessionid', 'value': rpc.getSessionID() }));

			ev.currentTarget.parentNode.appendChild(form);
			form.submit();
			form.remove();
		};

		const box = set.box(_('Backups'), null, [
			E('p', {}, [ _('Backups are manual. Download a copy to this device. Restoring a backup restarts the router.') ]),
			E('div', { class: 'u-mgmt-actions' }, [
				E('button', { type: 'button', class: 'btn', click: download }, [ _('Download backup') ]),
				E('a', { class: 'btn', href: L.url('admin/system/flash') }, [ _('Restore from backup') ])
			])
		]);
		box.dataset.sec = 'backups';
		return box;
	},

	passwordWarning() {
		return E('div', { 'class': 'u-sinfo warn' }, [
			data.icon('triangle-alert'),
			E('span', {}, [ _('No administrator password is set. Anyone on your network can sign in and change this router.') ])
		]);
	},

	password() {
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
			if (!this.isp || v.ispOn === this.isp.enabled) return;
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
		const ispField = this.isp && af.check('ispOn', _('ISP lookup'), this.isp.enabled, _('Show Internet provider'), {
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
		const box = set.box(_('Maintenance'), null, [
			link(leds ? _('LEDs: %d configured').format(leds) : _('LED configuration'), 'admin/system/leds'),
			link(_('Scheduled tasks'), 'admin/system/crontab'),
			link(_('All system settings (LuCI)'), 'admin/system/system'),
			E('div', { class: 'u-mgmt-restart' }, [
				E('button', { type: 'button', class: 'btn u-danger', click: reboot }, [ data.icon('power'), _('Restart') ])
			])
		]);
		box.dataset.sec = 'controls';
		return box;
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
			rollback_failed: _('The previous version could not be restored.')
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
		const rows = [];

		rows.push(E('p', { class: 'u-muted' }, [ _('EasyWRT web interface. OpenWrt firmware is updated separately.') ]));
		if (!st) {
			rows.push(E('p', {}, [ _('Update status is unavailable.') ]));
			this.updBody.replaceChildren(...rows);
			return;
		}

		const statusText = () => {
			if (running) return _('Updating to %s…').format(job.to);
			if (job && job.done && job.ok && st.current == job.to) return _('Updated to %s').format(st.current);
			if (job && job.done && !job.ok && job.to == st.latest && newer) return _('The update to %s did not finish').format(job.to);
			if (this.upd.checking) return _('Checking…');
			if (st.status == 'error') return _('Could not check');
			if (st.status == 'never') return _('Not checked yet');
			if (newer) return _('%s available').format(st.latest);
			return _('Up to date');
		};
		const statusClass = running ? '' : st.status == 'error' ? 'u-warn' : newer ? 'u-upd-new' : 'u-ok';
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
		if (newer && st.can_install === false && st.why && st.why != 'running' && st.why != 'no_update')
			rows.push(E('p', { class: 'u-warn' }, [ this.updError(st.why) ]));

		if (running || (job && job.done && !job.ok && job.to == st.latest && newer) || (job && job.done && job.ok && st.current == job.to)) {
			rows.push(E('div', { class: 'u-upd-progress' }, [
				running ? E('p', {}, [ _('You can close this page. The update continues on the router.') ]) : '',
				job && job.done && !job.ok ? E('p', { class: job.rolled_back && st.current == job.from ? 'u-ok' : 'u-warn' }, [
					job.rolled_back && st.current == job.from
						? _('%s was put back and is running.').format(job.from)
						: job.unchanged ? _('%s is still running.').format(job.from)
						: job.reason || this.updError(job.error)
				]) : '',
				job && job.done && job.ok && st.current == job.to
					? E('p', { class: 'u-ok' }, [ _('Reload the page to use the new version.'), ' ', E('button', { type: 'button', class: 'btn', click: () => location.reload() }, [ _('Reload') ]) ])
					: '',
				this.updSteps(job)
			]));
		}

		const notes = this.updNotes(st.notes, st.more);
		if (notes) rows.push(notes);

		if (st.status == 'ok' || st.status == 'error' || st.status == 'never') {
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
		if (this.upd.checking) return;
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

	confirmUpdate() {
		const st = this.upd.status;
		if (!st?.can_install) return;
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
