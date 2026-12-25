'use strict';
'require baseclass';
'require uci';
'require cortex.set as set';
'require cortex.ui as cui';
// Modified by EasyWRT on 2026-12-24; based on luci-cortex by dtechterminal.

/*
 * Optional Smart Queue helper (sqm-scripts, cake): loads the sqm UCI
 * config, reads and stages queue settings for the WAN editor, and draws
 * the dashboard's Traffic Prioritization card. Loaded only when the sqm
 * package files are present. Licensed to the public under the Apache
 * License 2.0.
 */

const INT = /^\d+$/;
const vRate = (v) => /^\d+(\.\d{1,3})?$/.test(v) && +v <= 10000 ? null : _('Enter a rate in Mbit/s, up to 10000.');

return baseclass.extend({
	have: false,

	load() {
		return set.loadOpt([ 'sqm' ]).then((have) => {
			this.have = have.includes('sqm');
			return this.have;
		});
	},

	/* the device a queue shapes: the PPP interface for PPPoE */
	sqmIface: (proto, name, dev) => proto == 'pppoe' ? `pppoe-${name}` : dev,

	extras(s, n) {
		const iface = s ? this.sqmIface(s.proto, n, s.device || '') : null;
		const q = iface ? uci.sections('sqm', 'queue').filter((x) => x.interface == iface)[0] : null;
		const mb = (k) => INT.test(k || '') ? String(+k / 1000) : '';

		return { q: q?.['.name'] || null, sqm: q?.enabled == '1', sqmdown: mb(q?.download), sqmup: mb(q?.upload) };
	},

	/* Smart Queue fields for the WAN editor; speed: newest speed test or null */
	fields(f, x, speed) {
		const nine = (r) => String(Math.floor(r * 0.9));
		const vQ = (dir) => (v, a) => {
			const e = vRate(v);
			if (e || !a.sqm || !speed?.[dir]) return e;
			return +v >= speed[dir] * 0.97 ? _('At or above the measured %.1f Mbit/s this only lowers your speed; use about %s.').format(speed[dir], nine(speed[dir])) : null;
		};

		/* Smart Queues only helps below the line's real rate: suggest 90%
		   of the newest speed test, and refuse rates at or above it */
		f.check('sqm', _('Smart Queues'), x.sqm, _('Keep latency low when the line is busy'), { show: (v) => v.advmode == 'manual',
			help: [
				_('Set the rates to about 90% of your measured speeds. Only worth it when latency rises a lot while the line is busy (a speed test shows it); otherwise it just caps your speed. Flows the hardware packet engine offloads skip the queue, so with hardware offloading on, only the remaining traffic is shaped.'),
				speed ? E('div', {}, [ _('Last speed test: %.1f / %.1f Mbit/s, so about %s / %s.').format(speed.down, speed.up, nine(speed.down), nine(speed.up)) ]) : ''
			] });
		f.input('sqmdown', _('Download (Mbit/s)'), x.sqmdown || (speed ? nine(speed.down) : ''), { show: (v) => v.advmode == 'manual' && v.sqm, placeholder: speed ? nine(speed.down) : '100', validate: vQ('down') });
		f.input('sqmup', _('Upload (Mbit/s)'), x.sqmup || (speed ? nine(speed.up) : ''), { show: (v) => v.advmode == 'manual' && v.sqm, placeholder: speed ? nine(speed.up) : '20', validate: vQ('up') });
	},

	/* stage queue changes for connection name; before: extras() at build time */
	save(name, v, b) {
		const iface = this.sqmIface(v.proto, name, uci.get('network', name, 'device') || '');
		const kb = (x) => String(Math.round(+x * 1000));

		if (v.sqm === undefined)
			return;

		const q = b.q ? uci.get('sqm', b.q) : null;
		const ch = v.sqm !== b.sqm || v.sqm && (v.sqmdown !== b.sqmdown || v.sqmup !== b.sqmup);
		const moved = q && q.interface != iface;

		if (v.sqm && (ch || moved)) {
			let sid = b.q || uci.sections('sqm', 'queue').filter((x) => x.interface == iface)[0]?.['.name'];
			const fresh = !b.q;

			if (!sid) {
				sid = iface.replace(/[^A-Za-z0-9_]/g, '_');
				sid = uci.get('sqm', sid) ? uci.add('sqm', 'queue') : uci.add('sqm', 'queue', sid);
				set.put('sqm', sid, 'qdisc', 'cake');
				set.put('sqm', sid, 'script', 'piece_of_cake.qos');
			}

			set.put('sqm', sid, 'interface', iface);
			if (fresh || v.sqmdown !== b.sqmdown) set.put('sqm', sid, 'download', kb(v.sqmdown));
			if (fresh || v.sqmup !== b.sqmup) set.put('sqm', sid, 'upload', kb(v.sqmup));
			set.put('sqm', sid, 'enabled', '1');
		}
		else if (!v.sqm && q) {
			if (ch) set.put('sqm', b.q, 'enabled', '0');
			if (moved) set.put('sqm', b.q, 'interface', iface);
		}
	},

	remove(n) {
		const s = uci.get('network', n);
		const iface = s ? this.sqmIface(s.proto, n, s.device || '') : null;
		uci.sections('sqm', 'queue').forEach((q) => { if (iface && q.interface == iface && q.enabled == '1') set.put('sqm', q['.name'], 'enabled', '0'); });
	},

	/* dashboard Traffic Prioritization card; v.haveSqm: config present */
	widget(v) {
		const have = this.have || v?.haveSqm === true;

		if (!have)
			return '';

		const qs = uci.sections('sqm', 'queue') || [];
		const q = qs.filter((x) => x.enabled == '1')[0];
		const mbit = (k) => (+k > 0 ? String(Math.round(+k / 100) / 10) : '-');
		const kinds = [ [ 'phone-call', _('Voice calls') ], [ 'video', _('Video calls') ], [ 'gamepad-2', _('Gaming') ], [ 'globe', _('DNS and browsing') ] ];

		return E('section', { 'class': 'u-box u-console' }, [
			E('a', { 'class': 'u-kv u-wspeed-h', 'href': L.url('admin/settings/internet') }, [ E('span', {}, [ _('Traffic Prioritization') ]),
				E('span', {}, [ q ? _('Active') : _('Off'), cui.icon('chevron-right') ]) ]),
			E('div', { 'class': 'u-dqos' }, kinds.map(([ i, t ]) => E('span', { 'class': `u-dqos-i${q ? '' : ' off'}`, 'data-tip': t, 'aria-label': t }, [ cui.icon(i) ]))),
			E('div', { 'class': 'u-wspeed-l' }, [ q
				? _('Smart Queues on %s: ↓ %s, ↑ %s Mbit/s. Calls and games go first when the line is busy.').format(q.interface || '?', mbit(q.download), mbit(q.upload))
				: _('Turn on Smart Queues so calls and games stay smooth when the line is busy.') ])
		]);
	},

	dashboardWidget(v) {
		return this.widget(v);
	}
});
