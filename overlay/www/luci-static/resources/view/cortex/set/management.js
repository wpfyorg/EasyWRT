'use strict';
'require view';
'require dom';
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

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), set.loadOpt([ 'system', 'luci', 'dropbear' ]), set.timezones(), set.countries(), data.info(), data.board(), data.isp(null), L.resolveDefault(dependencies(), {}) ]);
	},

	render([ , , zones, cl, info, board, isp, missing ]) {
		this.missing = missing;
		this.zones = zones || {};
		this.isp = typeof isp?.enabled == 'boolean' ? isp : null;
		this.info = info || {};
		this.board = board || {};
		this.countries = cl || [];
		this.root = E('div', { 'class': 'u-set u-mgmt' });
		this.draw();
		window.addEventListener('hashchange', () => this.jump());
		requestAnimationFrame(() => this.jump());

		return this.root;
	},

	/* #section -> scroll there (and open the password form) */
	jump() {
		const id = { '#password': 'password', '#backups': 'backups', '#maintenance': 'controls' }[location.hash];
		const node = id && this.root.querySelector(`[data-sec="${id}"]`);

		if (id == 'password')
			this.pwOpen(true);

		node?.scrollIntoView({ block: 'start' });
	},

	/*
	 * 11.1's Memory Usage card, with RAM and storage each as Used / Free /
	 * Total. RAM: used is what programs hold (total less MemAvailable);
	 * free is MemAvailable, which includes the file cache the kernel gives
	 * back on demand (shown in grey on the bar and named in the key).
	 * Storage: the writable flash (/overlay: settings and added packages),
	 * from statvfs in KiB; free is what is available to new files.
	 */
	memory() {
		const m = this.info.memory, r = this.info.root;

		if (!m?.total)
			return '';

		const cache = Math.min((m.buffered || 0) + (m.cached || 0), m.available ?? Infinity);
		const avail = m.available ?? Math.min(m.total, (m.free || 0) + cache);
		const used = Math.max(0, m.total - avail);
		const bar = (total, parts) => E('div', { 'class': 'u-mem' }, parts.map(([ cls, n ]) =>
			E('span', { 'class': cls, 'style': `width:${Math.max(0, Math.min(100, n * 100 / total)).toFixed(1)}%` })));
		const key = (items) => E('div', { 'class': 'u-mem-key' }, items.map(([ cls, t ]) =>
			E('span', {}, [ E('i', cls ? { 'class': cls } : {}), t ])));
		const head = (t) => E('div', { 'class': 'u-mem-h' }, [ t ]);
		const out = [
			head(_('RAM')),
			bar(m.total, [ [ 'u-mem-used', used ], [ 'u-mem-cache', cache ] ]),
			key([ [ 'u-mem-used', _('Used %s').format(data.fmtBytes(used)) ],
				[ 'u-mem-free', cache ? _('Free %s (%s of it cache)').format(data.fmtBytes(avail), data.fmtBytes(cache)) : _('Free %s').format(data.fmtBytes(avail)) ],
				[ '', _('Total %s').format(data.fmtBytes(m.total)) ] ])
		];

		if (r?.total) {
			const total = r.total * 1024, free = (r.avail ?? r.free) * 1024, rused = Math.max(0, total - free);

			out.push(head(_('Storage')),
				bar(total, [ [ 'u-mem-used', rused ] ]),
				key([ [ 'u-mem-used', _('Used %s').format(data.fmtBytes(rused)) ], [ 'u-mem-free', _('Free %s').format(data.fmtBytes(free)) ], [ '', _('Total %s').format(data.fmtBytes(total)) ] ]));
		}

		return set.box(E('span', {}, [ _('Memory and Storage'), ' ', E('span', { 'class': 'u-muted' }, [ this.board.model || '' ]) ]), null, out, null, 'mgmt-mem');
	},

	draw() {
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

		if (sys.zonename && zn.indexOf(sys.zonename) < 0) zn.unshift(sys.zonename);

		f.input('hostname', _('Name'), sys.hostname || '', { validate: (v) => set.vHost(v) });
		f.select('zonename', _('Location / Time Zone'), sys.zonename || 'UTC', zn.map((z) => [ z, z.replace(/_/g, ' ') ]));
		if (radios.length && cl.length)
			f.select('country', _('Country/Region'), cc, [ [ '', _('Not set') ] ].concat(cc == '*' ? [ [ cc, _('Different on each radio') ] ] : [],
				cc && cc != '*' && !cl.some(([ k ]) => k == cc) ? [ [ cc, cc ] ] : [], cl),
				{ help: _('Sets the WiFi radio rules (channels and transmit power) on every radio.') });
		else if (radios.length)
			f.input('country', _('Country/Region'), cc, { placeholder: 'IN',
				validate: (v) => set.vCountry(v) });
		if (lang != null)
			f.select('lang', _('Language'), lang, [ [ 'auto', _('Same as this browser') ] ].concat(langs));
		f.check('ntp', _('Network Time Protocol (NTP)'), ntp.enabled != '0', _('Auto'));
		f.input('servers', _('NTP Servers'), L.toArray(ntp.server).join(' '), { show: (v) => v.ntp,
			validate: (v) => v.split(/\s+/).filter(Boolean).length ? null : _('Enter at least one server.') });
		f.check('ntpd', _('NTP Server for Clients'), ntp.enable_server == '1', _('Answer time requests from the local network'), { show: (v) => v.ntp });
		if (ssh.length)
			f.check('ssh', _('SSH'), sshOn, _('SSH server (dropbear)'), { help: _('Turning it off also stops SSH logins with a key. Changes apply with Apply Changes.') });

		const general = set.editor({
			flat: true,
			form: f,
			back: () => { [ 'system', 'dropbear', 'luci', 'wireless' ].forEach((c) => uci.unload(c)); Promise.all([ uci.load('system'), set.quiet(uci.load('dropbear'), null),
				set.quiet(uci.load('luci'), null), set.quiet(uci.load('wireless'), null) ]).then(() => this.draw()); },
			save: (v) => {
				const sid = sys['.name'];

				set.put('system', sid, 'hostname', v.hostname);

				if (v.country != null && v.country != cc)
					radios.forEach((d) => set.put('wireless', d['.name'], 'country', v.country));

				if (v.lang != null && v.lang != lang)
					set.put('luci', 'main', 'lang', v.lang);

				if (v.zonename != (sys.zonename || 'UTC')) {
					set.put('system', sid, 'zonename', v.zonename);
					set.put('system', sid, 'timezone', this.zones[v.zonename]?.tzstring || 'UTC0');
				}

				if (v.ssh != null && v.ssh != sshOn)
					ssh.forEach((d) => set.put('dropbear', d['.name'], 'enable', v.ssh ? (d.enable == '1' ? '1' : null) : '0'));

				if (!uci.get('system', 'ntp'))
					uci.add('system', 'timeserver', 'ntp');

				set.put('system', 'ntp', 'enabled', v.ntp ? (ntp.enabled == '1' ? '1' : null) : '0');
				set.put('system', 'ntp', 'server', v.ntp ? v.servers.split(/\s+/).filter(Boolean) : L.toArray(ntp.server));
				set.put('system', 'ntp', 'enable_server', v.ntp && v.ntpd ? '1' : (ntp.enable_server == '0' ? '0' : null));
			}
		});

		dom.content(this.root, [
			this.memory(),
			this.features(),
			general,
			this.section('backups', null, this.backups()),
			this.section('advanced', _('Advanced'), this.advanced()),
			this.section('controls', _('Controls'), this.controls())
		]);
	},

	features() {
		const names = { live: _('Live traffic stream'), clients: _('Client identification'), activity: _('Traffic accounting'),
			history: _('Historical throughput'), measurements: _('Speed tests and latency'), channels: _('Channel AI') };
		const rows = Object.entries(names).map(([id, name]) => {
			const absent = this.missing[id];
			const text = !Array.isArray(absent) ? _('Unknown') : absent.length ? _('Missing: %s').format(absent.join(', ')) : _('Installed');
			return this.row(name, E('span', { class: text === _('Installed') ? 'u-ok' : 'u-muted' }, [text]));
		});
		rows.push(E('p', { class: 'u-fhelp' }, [
			_('Installed packages do not guarantee running services or compatible radios. Enable accounting and interface statistics for history. After adding modules, run /usr/libexec/easywrt-services start and reload rpcd, or reboot.'),
			' ', this.link(null, _('Software'), { href: L.url('admin/system/package-manager') })
		]));
		return set.box(_('EasyWRT feature dependencies'), 'puzzle', rows, null, 'easywrt-features');
	},

	section(id, title, rows) {
		return E('div', { 'class': 'u-form', 'data-sec': id }, [ title ? E('div', { 'class': 'u-fhead' }, [ title ]) : '' ].concat(rows));
	},

	row(label, ctl, cls) {
		return E('div', { 'class': `u-frow${cls ? ` ${cls}` : ''}` }, [ E('div', { 'class': 'u-flabel' }, [ label ]), E('div', { 'class': 'u-fctl u-fstatic' }, Array.isArray(ctl) ? ctl : [ ctl ]) ]);
	},

	link(icon, label, o) {
		return E(o.href ? 'a' : 'button', Object.assign({ 'class': 'u-link u-bk-act' }, o.href ? { 'href': o.href } : { 'type': 'button', 'click': o.click }),
			[ icon ? data.icon(icon) : '', E('span', {}, [ label ]) ]);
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

		return [
			this.row(_('Automatic Backups'), E('label', { 'class': 'u-fcheck u-fdis', 'data-tip': _('OpenWrt keeps no automatic configuration backups.') }, [
				E('input', { 'type': 'checkbox', 'disabled': '' }), E('span', { 'class': 'u-muted' }, [ _('Off') ]) ])),
			this.row(_('Backup Files'), E('div', { 'class': 'u-bk-col' }, [
				this.link(null, _('Download Backup'), { click: download }),
				this.link(null, _('Restore from Backup'), { href: L.url('admin/system/flash') }),
				E('p', { 'class': 'u-fhelp' }, [ _('Backups are downloaded to this computer and are not stored on the router. Restoring a backup reboots the router.') ])
			]))
		];
	},

	pwOpen(on) {
		if (this.pw) this.pw.hidden = !on;
		if (on) this.pw?.querySelector('input')?.focus();
	},

	/* password (applied at once through rpcd, like LuCI's own page), appearance, logo */
	advanced() {
		const nopw = !!document.getElementById('u-nopw');
		const pf = new set.Form();
		const pmsg = E('div', { 'class': 'u-acts-msg', 'role': 'status' });
		const leds = uci.sections('system', 'led').length;

		pf.input('pw', _('New Password'), '', { password: true, validate: (v) => set.vAdminPw(v) });
		pf.input('pw2', _('Confirm Password'), '', { password: true, validate: (v, a) => v == a.pw ? null : _('The passwords do not match.') });
		pf.text('', E('button', { 'type': 'button', 'class': 'btn cbi-button-positive', 'click': () => {
			if (!pf.validate()) return;

			set.setPassword('root', pf.values().pw).then((ok) => {
				dom.content(pmsg, ok ? _('Password set. Log in with it from now on.') : _('The password could not be set.'));
				pmsg.className = `u-acts-msg ${ok ? 'u-ok' : 'u-bad'}`;
			});
		} }, [ _('Set Password') ]));
		pf.refresh();
		this.pw = E('div', { 'class': 'u-mgmt-pw', 'data-sec': 'password', 'hidden': nopw ? null : '' }, [
			E('p', { 'class': 'u-muted' }, [ _('The password of the root account, for this web interface and SSH.') ]), pf.node, pmsg ]);

		const mode = document.documentElement.getAttribute('data-cx-mode') || 'auto';
		const af = new set.Form(() => {
			const v = af.values();

			window.cortexSetMode?.(v.mode);
			if (!this.isp || v.ispOn === this.isp.enabled) return;
			const input = af.node.querySelector('input[type="checkbox"]');
			if (input.disabled) return;
			input.disabled = true;
			callIspSet(!!v.ispOn).then((r) => {
				if (r.enabled !== v.ispOn) throw new Error(_('Could not save ISP lookup preference.'));
				this.isp.enabled = r.enabled;
			}).catch((err) => {
				input.checked = !!this.isp.enabled;
				ui.addNotification(null, E('p', {}, [ err.message ]));
			}).finally(() => { input.disabled = false; });
		});

		af.radios('mode', _('Theme'), mode, [ [ 'light', _('Light') ], [ 'dark', _('Dark') ], [ 'auto', _('System') ] ],
			{ helpPopover: true, help: _('Saved in this browser.') });
		if (this.isp)
			af.check('ispOn', _('ISP lookup'), this.isp.enabled, _('Show the name of your Internet provider'), {
				help: _('Allow this router to contact speed.cloudflare.com to identify your provider once a day and when the Internet connection changes.')
			});

		return [
			this.row(_('Password'), [
				nopw ? set.info(_('No administrator password is set. Anyone on your network can sign in and change this router.')) : '',
				this.link(null, _('Change Password'), { click: () => this.pwOpen(this.pw.hidden) })
			], nopw ? 'warn' : null),
			this.pw,
			af.node,
			this.row(_('LED / Screen'), this.link(null, leds ? _('LEDs: %d configured').format(leds) : _('LED Configuration'), { href: L.url('admin/system/leds') })),
			this.row(_('More'), E('div', { 'class': 'u-bk-col' }, [
				this.link(null, _('Scheduled Tasks'), { href: L.url('admin/system/crontab') }),
				this.link(null, _('All system settings (LuCI)'), { href: L.url('admin/system/system') })
			]))
		];
	},

	controls() {
		const reboot = (ev) => {
			const opener = ev.currentTarget;
			const close = () => { ui.hideModal(); opener.focus(); };
			const cancel = E('button', { 'type': 'button', 'class': 'btn', 'click': close }, [ _('Cancel') ]);

			ui.showModal(_('Restart the router?'), [
				E('p', {}, [ _('The router restarts now. Every device loses its connection for about two minutes.') ]),
				E('div', { 'class': 'button-row' }, [ cancel,
					E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': () => set.reboot().then((r) => {
						if (r != 0) throw new Error(_('The reboot command failed with code %d').format(r));

						ui.showModal(_('Rebooting…'), [ E('p', { 'class': 'spinning' }, [ _('Waiting for the router to come back…') ]) ]);
						window.setTimeout(() => ui.awaitReconnect(), 15000);
					}).catch((e) => { ui.hideModal(); ui.addNotification(null, E('p', {}, [ e.message ])); }) }, [ _('Restart') ])
				])
			]);
			requestAnimationFrame(() => requestAnimationFrame(() => {
				if (cancel.isConnected && document.body.classList.contains('modal-overlay-active'))
					cancel.focus();
			}));
		};

		return [
			this.row(_('Restart'), E('button', { 'type': 'button', 'class': 'btn u-danger', 'click': reboot }, [ data.icon('power'), ' ', _('Restart') ]))
		];
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
