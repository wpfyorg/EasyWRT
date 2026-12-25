'use strict';
'require baseclass';
'require uci';
'require cortex.data as data';
'require cortex.set as set';
// Modified by EasyWRT on 2026-12-24; based on luci-cortex by dtechterminal.

/*
 * The per-radio rows of a device's Settings tab (Devices › router ›
 * Settings › Radios), as UniFi lays them out per band: Channel Width
 * chips, Channel, Transmit Power (Auto / High / Medium / Low / Custom /
 * Disabled) and Minimum RSSI. The same limits as the WiFi radio editor:
 * widths from iwinfo, and 160 MHz / DFS channels only when the radio data
 * proves they are available or does not say they are unsupported. Channel
 * AI's optional status is passed in as ctx.ai; without it the limits are
 * unknown, not unsupported. Licensed to the public under the Apache
 * License 2.0.
 */

/* "VHT80" -> "80" */
const widthOf = (htmode) => (/(\d+)$/.exec(htmode || '') || [])[1];
const on = (v) => v == '1' || v === true;
const has160 = (modes) => (modes || []).some((m) => /^(VHT|HE|EHT)160$/.test(m));

/* the optional Channel AI status entry for one radio, with its running flag */
function radioStatus(st, name) {
	const r = (st?.radios || []).find((x) => x.name == name);
	return r ? { ...r, running: !!st.enabled && !!st.running } : null;
}

/* Is this channel a DFS channel? From the daemon's per-channel flag when it
   has one; otherwise the 5250-5730 MHz range. */
function isDfs(r, ch, mhz) {
	const c = (r?.channels || []).filter((x) => x.channel == ch)[0];

	if (typeof c?.dfs == 'boolean' && r?.running !== false) return c.dfs;

	return mhz ? mhz >= 5250 && mhz <= 5730 : ch >= 52 && ch <= 144;
}

/* true / false only when the radio data proves it; null when unknown */
function dfsState(r) {
	if (!r || !r.running || !r.dfs || typeof r.dfs.available != 'boolean') return null;
	return r.dfs.available;
}

function w160State(r, modes) {
	const listed = modes && modes.length ? has160(modes) : null;

	if (listed === false) return false;
	if (!r || !r.running || !r.width160 || typeof r.width160.available != 'boolean') return null;
	return !!r.width160.available;
}

function span(chans) {
	if (!chans.length) return '';

	return chans.length > 1 ? `${chans[0]}-${chans[chans.length - 1]}` : String(chans[0]);
}

/* hostapd rejects association below this (rssi_reject_assoc_rssi); the
   UniFi default when the box is ticked */
const RSSI_DEF = -80;

/* Transmit power presets, as steps below the radio's maximum from
   iwinfo's txpowerlist: High = maximum, Medium = 6 dB less, Low = 12 dB
   less (each the nearest listed level at or below). Auto leaves txpower
   unset (the driver's regulatory maximum). */
const STEP = { high: 0, medium: 6, low: 12 };

/* Preserve the configured family, including HE/EHT. Never synthesize HT support. */
function famOf(modes, htmode) {
	const saved = /^(EHT|HE|VHT|HT)(20|40|80|160|320)$/.exec(htmode || '');
	if (htmode) return saved?.[1] || null;
	return [ 'EHT', 'HE', 'VHT', 'HT' ].find((p) => modes.some((m) => m.startsWith(p))) || null;
}

/*
 * The widths a radio can be set to, as htmode suffixes in order: iwinfo's
 * htmodes of the radio's family, 160 when w160 is true or null (unknown;
 * only false proves it unsupported), and the configured width (htmode)
 * always, so saving never changes it silently. -> [ '20', '40', '80' ]
 */
function widths(modes, htmode, w160) {
	const fam = famOf(modes, htmode);
	const cur = widthOf(htmode);
	const allow160 = w160 === true || w160 === null;
	const out = modes.filter((m) => new RegExp(`^${fam}\\d+$`).test(m)).map((m) => m.slice(fam.length))
		.filter((w) => +w <= 80 || (w == '160' && allow160) || w == cur);

	if (cur && out.indexOf(cur) < 0) out.push(cur);

	return out.sort((a, b) => a - b);
}

function level(powers, preset) {
	const max = Math.max.apply(null, powers.map((p) => +p.dbm));
	const want = max - STEP[preset];
	const fit = powers.map((p) => +p.dbm).filter((d) => d <= want).sort((a, b) => b - a)[0];

	return fit ?? Math.min.apply(null, powers.map((p) => +p.dbm));
}

/* the preset a saved txpower matches, or 'custom' */
function presetOf(powers, d) {
	if (on(d.disabled)) return 'off';
	if (d.txpower == null || d.txpower === '') return 'auto';
	if (!powers.length) return 'custom';

	for (const k of [ 'high', 'medium', 'low' ])
		if (String(level(powers, k)) == String(d.txpower)) return k;

	return 'custom';
}

return baseclass.extend({
	BAND: data.BAND,
	widthOf: widthOf,
	famOf: famOf,
	widths: widths,
	radioStatus: radioStatus,
	isDfs: isDfs,
	dfsState: dfsState,
	w160State: w160State,
	span: span,

	/* every wifi-device with its band (wireless must be loaded) */
	devices(rinfo) {
		return uci.sections('wireless', 'wifi-device').map((d) => Object.assign({}, d, { band: data.bandOf(d, rinfo) }));
	},

	/* -> Promise of { name: { freqs, powers } } for every radio */
	load(devs) {
		return Promise.all(devs.map((d) => Promise.all([ set.freqs(d['.name']), set.powers(d['.name']) ])))
			.then((r) => devs.reduce((o, d, i) => (o[d['.name']] = { freqs: r[i][0] || [], powers: r[i][1] || [] }, o), {}));
	},

	/*
	 * Adds one radio's rows to form f under a band heading; keys are
	 * prefixed with the radio name. -> a save(values) function that stages
	 * the changes (set.put leaves unchanged options alone).
	 * ctx: { rinfo (getWirelessDevices), ai (optional chanai.status()), lists ({ freqs, powers }) }
	 */
	rows(f, d, ctx) {
		const name = d['.name'];
		const k = (x) => `${name}.${x}`;
		const iw = ctx.rinfo?.[name]?.iwinfo || {};
		const modes = iw.htmodes || [];
		const fam = famOf(modes, d.htmode);
		const ai = radioStatus(ctx.ai, name);
		const dfs = dfsState(ai);
		const fl = (ctx.lists?.freqs || []).filter((c) => c.channel && !c.restricted && !(c.flags || []).includes('no_ir'));
		const powers = (ctx.lists?.powers || []).filter((p) => p.dbm != null);
		const curW = widthOf(d.htmode);
		const isDfsChan = (c) => d.band == '5g' && isDfs(ai, c.channel, c.mhz);

		/* widths: the radio's own family; 160 only when proven unsupported is excluded */
		const ws = widths(modes, d.htmode, w160State(ai, modes));

		/* channels: DFS ones excluded only when radar detection is proven unavailable; the saved one stays */
		const chans = [ [ 'auto', _('Auto') ] ].concat(fl.filter((c) => dfs !== false || !isDfsChan(c)).map((c) => [ String(c.channel), String(c.channel) ]));
		if (d.channel && d.channel != 'auto' && !chans.some((c) => c[0] == String(d.channel)))
			chans.push([ String(d.channel), String(d.channel) ]);

		const preset = presetOf(powers, d);
		const rssi = d.rssi_reject_assoc_rssi;

		f.head(data.BAND[d.band] ? `${data.BAND[d.band]} · ${name}` : name, { cls: 'u-rad-band' });
		if (ws.length > 1)
			f.chips(k('width'), _('Channel Width'), curW || ws[0], ws.map((w) => [ w, w ]), { cls: 'u-rad-w', show: (v) => v[k('tx')] != 'off' });
		f.select(k('channel'), _('Channel'), d.channel || 'auto', chans, { cls: ws.length > 1 ? 'u-rad-ch' : null, show: (v) => v[k('tx')] != 'off' });
		f.chips(k('tx'), _('Transmit Power'), preset, [
			[ 'auto', _('Auto') ], [ 'high', _('High') ], [ 'medium', _('Medium') ], [ 'low', _('Low') ], [ 'custom', _('Custom') ], [ 'off', _('Disabled') ]
		].filter(([ v ]) => powers.length || [ 'auto', 'off', preset ].includes(v)), {
			cls: 'u-rad-tx',
			help: d.band == '5g' ? _('Auto uses the most the radio rules allow on the channel.') : null, helpPopover: true
		});
		f.input(k('dbm'), '', preset == 'custom' ? (d.txpower || '') : String(powers.length ? level(powers, 'high') : ''), {
			type: 'number', cls: 'u-rad-dbm', placeholder: 'dBm',
			show: (v) => v[k('tx')] == 'custom',
			validate: (v, all) => {
				if (all[k('tx')] != 'custom') return null;
				if (!/^\d+$/.test(v)) return _('Enter the power in dBm.');
				if (preset == 'custom' && v == d.txpower) return null;
				if (!powers.length) return _('The driver did not report any power levels.');
				const max = Math.max.apply(null, powers.map((p) => +p.dbm));
				return +v >= 1 && +v <= max ? null : _('Enter 1-%d dBm.').format(max);
			}
		});
		f.check(k('rssi'), '', rssi != null && rssi !== '', E('span', { 'data-tip': _('Devices with a weaker signal than this are refused, so they join a closer access point instead.') }, [ _('Minimum RSSI') ]), {
			show: (v) => v[k('tx')] != 'off'
		});
		f.input(k('rssiv'), '', rssi || String(RSSI_DEF), {
			type: 'number', cls: 'u-rad-dbm', placeholder: 'dBm',
			show: (v) => v[k('tx')] != 'off' && v[k('rssi')],
			validate: (v, all) => !all[k('rssi')] || all[k('tx')] == 'off' || (/^-\d+$/.test(v) && +v >= -94 && +v <= -40) ? null : _('Enter -94 to -40 dBm.')
		});

		return (v) => {
			const put = (o, val) => set.put('wireless', name, o, val);
			const tx = v[k('tx')];

			if ((tx == 'off') != on(d.disabled))
				put('disabled', tx == 'off' ? '1' : null);
			if (tx == 'off') return;

			const w = v[k('width')];
			if (w && w != (curW || ws[0]) && modes.includes(`${fam}${w}`))
				put('htmode', `${fam}${w}`);
			if (v[k('channel')] != (d.channel || 'auto'))
				put('channel', v[k('channel')]);
			if (tx != preset || (tx == 'custom' && v[k('dbm')] != d.txpower))
				put('txpower', tx == 'auto' ? null : tx == 'custom' ? v[k('dbm')] : String(level(powers, tx)));
			if (v[k('rssi')] != !!rssi || (v[k('rssi')] && v[k('rssiv')] != rssi))
				put('rssi_reject_assoc_rssi', v[k('rssi')] ? v[k('rssiv')] : null);
		};
	}
});
