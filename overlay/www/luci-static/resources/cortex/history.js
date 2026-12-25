'use strict';
'require baseclass';
'require cortex.data as data';
// Modified by EasyWRT on 2026-12-24; based on luci-cortex by dtechterminal.

/*
 * Optional history helper: reads collectd's RAM-backed RRD files through
 * rrdtool fetch and returns { times: [ms], cols: [[value|null...] per data
 * source] }, or null when unavailable. No daemon or collector setup.
 * Licensed to the public under the Apache License 2.0.
 */

/* rrdtool start and resolution (s) for each range */
const RANGES = {
	'1h': { start: '-1h', res: 60 },
	'1d': { start: '-1d', res: 300 },
	'1w': { start: '-1w', res: 2100 },
	'1m': { start: '-30d', res: 2100 }
};

return baseclass.extend({
	rrd(file, range, consolidation = 'AVERAGE') {
		const R = RANGES[range];

		if (!R) return Promise.resolve(null);

		return L.resolveDefault(data.exec('/usr/bin/rrdtool', [ 'fetch', file, consolidation, '-s', R.start, '-r', String(R.res) ]), null).then((res) => {
			if (!res || res.code != 0)
				return null;

			const out = { times: [], cols: [] };

			String(res.stdout || '').split('\n').forEach((l) => {
				const m = l.match(/^(\d+):((?:\s+\S+)+)/);

				if (!m)
					return;

				out.times.push(+m[1] * 1000);
				m[2].trim().split(/\s+/).forEach((x, k) => {
					const n = parseFloat(x);

					(out.cols[k] ??= []).push(isFinite(n) ? n : null);
				});
			});

			return out;
		});
	}
});
