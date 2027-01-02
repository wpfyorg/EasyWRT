// Per-client traffic history in RAM: ring buffers of byte counts per
// client, one hour at 1-minute and 24 hours at 5-minute resolution.
//
// sample() takes cumulative per-MAC counters (from nlbwmon) and books the
// difference to the previous sample into the slot of now. A client gets a ring
// buffer on its first traffic; at most max_clients (64) rings are kept and
// the least recently active one makes way. Nothing is written to flash.
//
//   const h = create({ max_clients: 64 });
//   sample(h, now, [ [ 'AA:BB:..', rx_bytes, tx_bytes ], ... ]);
//   query(h, 'AA:BB:..', '1h' | '1d') -> { step, start, rx: [...], tx: [...], span }
//
// query() returns bytes per slot, oldest first; null where nothing was
// recorded (before the client's first traffic or the daemon's start). The
// slot k covers [start + k*step, start + (k+1)*step); "span" is how many
// seconds of the last slot have been sampled so far.
'use strict';

// the history bucket width (1 min / 5 min) is independent of the sample
// cadence; SAMPLE_S is the bandwidth monitor's own refresh and the default
// rate age here and in rpcd
export const SAMPLE_S = 30;

// live per-client rates are sampled this often while the collector runs
export const LIVE_S = 2;

// live rate samples kept in RAM per client for the table sparklines
export const LIVE_HISTORY = 40;

// a browser reading the rates keeps the fast period alive for this long
export const LIVE_WANT_S = 20;

// the sampling period for the age of the latest light-list request
export function live_period(wanted, now) {
	if (wanted == null)
		return SAMPLE_S;

	const age = now - wanted;

	return age >= 0 && age <= LIVE_WANT_S ? LIVE_S : SAMPLE_S;
};

// whether period seconds passed since last; also true when the clock was set
// back, so nothing waits until the old time comes around again
export function due(last, now, period) {
	return !last || now < last || now - last >= period;
};

export const RANGES = {
	'1h': { step: 60, n: 60, key: 'f' },
	'1d': { step: 300, n: 288, key: 'c' }
};

const UNKNOWN = '00:00:00:00:00:00';

function zeros(n) {
	const a = [];

	for (let i = 0; i < n; i++)
		push(a, 0);

	return a;
}

export function create(opts) {
	return {
		max: opts?.max_clients ?? 64,
		max_totals: opts?.max_totals ?? 1024,
		totals: {},    // MAC -> [ rx, tx ] at the last sample
		rings: {},     // MAC -> ring
		live: {},      // MAC -> { active, samples: [ [ up, down ], ... ] }
		first: null,   // time of the first sample
		last: null     // time of the last sample
	};
};

function ring(now) {
	const r = { active: now };

	for (let name, R in RANGES) {
		const k = R.key, m = int(now / R.step);

		r[k + 'rx'] = zeros(R.n);
		r[k + 'tx'] = zeros(R.n);
		r[k + 'since'] = m;
		r[k + 'last'] = m;
	}

	return r;
}

function evict(h) {
	let old = null;

	for (let mac, r in h.rings)
		if (old == null || r.active < h.rings[old].active)
			old = mac;

	if (old != null)
		delete h.rings[old];
}

/* book drx/dtx at time now: clear the slots skipped since the last write */
function book(r, now, drx, dtx) {
	for (let name, R in RANGES) {
		const k = R.key, m = int(now / R.step);
		const rx = r[k + 'rx'], tx = r[k + 'tx'];
		let last = r[k + 'last'];

		if (m - last >= R.n)
			last = m - R.n;

		for (let s = last + 1; s <= m; s++) {
			rx[s % R.n] = 0;
			tx[s % R.n] = 0;
		}

		rx[m % R.n] += drx;
		tx[m % R.n] += dtx;
		r[k + 'last'] = max(r[k + 'last'], m);
	}
}

export function sample(h, now, rows) {
	const seen = {};
	const baseline = (h.last == null);

	h.first ??= now;

	for (let row in rows) {
		const mac = row?.[0], rx = +row[1], tx = +row[2];

		if (type(mac) != 'string' || mac == UNKNOWN || rx != rx || tx != tx)
			continue;

		seen[mac] = true;

		const p = h.totals[mac];

		if (p == null && length(h.totals) >= h.max_totals)
			continue;

		h.totals[mac] = [ rx, tx ];

		// a new MAC or the first sample only sets the baseline
		if (baseline || p == null)
			continue;

		const drx = rx - p[0], dtx = tx - p[1];

		// counters went back (new accounting period, nlbwmon restart)
		if (drx < 0 || dtx < 0)
			continue;

		let r = h.rings[mac];

		if (!r) {
			if (!drx && !dtx)
				continue;

			if (length(h.rings) >= h.max)
				evict(h);

			r = h.rings[mac] = ring(h.last);
		}

		book(r, now, drx, dtx);

		if (drx || dtx)
			r.active = now;
	}

	// gone from the counters: forget the baseline, keep the ring
	for (let mac in keys(h.totals))
		if (!seen[mac])
			delete h.totals[mac];

	h.last = now;
};

export function query(h, mac, range) {
	const R = RANGES[range];

	if (!R)
		return null;

	const k = R.key;
	const out = { step: R.step, start: null, rx: [], tx: [], span: 0 };

	if (h.last == null)
		return out;

	const end = int(h.last / R.step);
	const first = int(h.first / R.step);
	const r = h.rings[mac];

	out.start = (end - R.n + 1) * R.step;
	out.span = h.last - end * R.step;

	for (let m = end - R.n + 1; m <= end; m++) {
		let rx = null, tx = null;

		if (r && m >= r[k + 'since'] && m <= r[k + 'last']) {
			rx = r[k + 'rx'][m % R.n];
			tx = r[k + 'tx'][m % R.n];
		}
		else if (m > first) {
			// sampled, but no traffic booked for this client
			rx = tx = 0;
		}

		push(out.rx, rx);
		push(out.tx, tx);
	}

	return out;
};

// Cap a client's growth to the port's traffic since its last real change.
// state[mac] keeps raw counters, capped totals and the port mark.
export function cap(state, mac, rx, tx, port) {
	let s = state[mac], mark = port ? [ port.rx, port.tx, port.port ] : null;
	if (!s) { state[mac] = s = { raw: [ rx, tx ], out: [ rx, tx ], mark: mark }; return [ rx, tx ]; }
	if (rx < s.raw[0] || tx < s.raw[1]) { s.raw = [ rx, tx ]; s.out = [ min(rx, s.out[0]), min(tx, s.out[1]) ]; s.mark = mark; return [ s.out[0], s.out[1] ]; }
	let usable = port && s.mark && port.port == s.mark[2] && port.rx >= s.mark[0] && port.tx >= s.mark[1];
	let g = [ rx - s.raw[0], tx - s.raw[1] ];
	for (let i = 0; i < 2; i++) {
		let room = usable ? (i ? port.tx - s.mark[1] : port.rx - s.mark[0]) : 0;
		if (g[i] < 65536 || !usable) s.out[i] += g[i];
		else s.out[i] += g[i] < room ? g[i] : room;
	}
	if (usable) { if (g[0] >= 65536) s.mark[0] = port.rx; if (g[1] >= 65536) s.mark[1] = port.tx; }
	else s.mark = mark;
	s.raw = [ rx, tx ];
	return [ s.out[0], s.out[1] ];
};

/*
 * Live rates from the same counters: st keeps the last different reading
 * per MAC. rows are [ mac, rx_bytes, tx_bytes, conns ], now in seconds.
 * Returns MAC -> { conns, rx, tx, down, up } with down/up in bit/s from
 * the last two different readings; null until a MAC has two, 0 when nothing
 * changed for more than two periods (default SAMPLE_S) and 5 s. The only
 * copy of this rule: the UI reads the result.
 */
export function rates(st, now, rows, max_macs, period) {
	period = period ?? SAMPLE_S;
	const out = {};

	for (let row in rows) {
		const mac = row?.[0], rx = +row[1], tx = +row[2];

		if (type(mac) != 'string' || rx != rx || tx != tx)
			continue;

		const p = st[mac];

		if (p == null && length(st) >= (max_macs ?? 1024))
			continue;

		const e = { conns: row[3] ?? null, rx: rx, tx: tx, down: null, up: null };

		if (!p || p.rx != rx || p.tx != tx) {
			if (p && now > p.t)
				p.rate = [ max(0, (rx - p.rx) * 8 / (now - p.t)), max(0, (tx - p.tx) * 8 / (now - p.t)) ];

			st[mac] = { t: now, rx: rx, tx: tx, rate: p?.rate };
		}

		const q = st[mac];

		if (q.rate && !due(q.t, now, 2 * period + 5)) {
			e.down = q.rate[0];
			e.up = q.rate[1];
		}
		else if (p) {
			e.down = 0;
			e.up = 0;
		}

		out[mac] = e;
	}

	for (let mac in keys(st))
		if (!out[mac])
			delete st[mac];

	return out;
};

/* Remember the latest live rate pair per client in RAM, oldest first at
 * most max samples per client and h.max clients in total. */
export function remember(h, now, rates, max) {
	max = max ?? LIVE_HISTORY;

	for (let mac, e in rates) {
		if (e?.up == null || e?.down == null)
			continue;

		let r = h.live[mac];
		const busy = e.up != 0 || e.down != 0;

		if (!r) {
			if (!busy)
				continue;

			if (length(h.live) >= h.max) {
				let old = null;

				for (let m, x in h.live)
					if (old == null || x.active < h.live[old].active)
						old = m;

				if (old != null)
					delete h.live[old];
			}

			r = h.live[mac] = { active: now, samples: [] };
		}

		push(r.samples, [ e.up, e.down ]);

		if (length(r.samples) > max)
			shift(r.samples);

		if (busy)
			r.active = now;
	}
};

export function live_history(h) {
	const out = {};

	for (let mac, r in h.live)
		out[mac] = r.samples;

	return out;
};

/* clients with a ring, most recently active first */
export function active(h) {
	return sort(keys(h.rings), (a, b) => h.rings[b].active - h.rings[a].active);
};

/* rough memory use in bytes: one machine word per slot */
export function size(h) {
	let slots = 0;

	for (let name, R in RANGES)
		slots += 2 * R.n;

	return length(h.rings) * (slots * 8 + 256) + length(h.totals) * 96;
};
