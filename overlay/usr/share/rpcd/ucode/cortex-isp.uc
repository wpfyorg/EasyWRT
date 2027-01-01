// Modified by EasyWRT on 2026-12-20; based on luci-cortex by dtechterminal.
// EasyWRT: only query Cloudflare after explicit opt-in in Management.
// No configuration, unreadable consent or invalid values mean disabled.
// Licensed to the public under the Apache License 2.0.
'use strict';

import { readfile, stat, unlink, writefile, mkdir, lsdir } from 'fs';
import { connect } from 'ubus';
import * as isp from 'cortex.isp';
import { private_dir } from 'cortex.common';
import { valid_netdev } from 'cortex.netdev';


const CONSENT = '/etc/cortex/isp-enabled';

function enabled() {
	return readfile(CONSENT) === '1';
}

/* the uplink: the main table's IPv4 default route, its device and gateway */
function uplink() {
	for (let l in split(readfile('/proc/net/route') ?? '', '\n')) {
		const f = split(trim(l), /\s+/);

		if (length(f) > 3 && f[1] == '00000000' && f[7] == '00000000')
			return { dev: f[0], gw: f[2] };
	}

	return null;
}

/* what the cached answer belongs to: that device and gateway, asked
   through the device ("/dev": an answer from before, asked along the
   router's own route, is not reused) */
function uplink_key() {
	const u = uplink();

	return u ? `${u.dev}/${u.gw}/dev` : null;
}

/*
 * The cached answer in the files p (isp.paths()) if it belongs to key, and
 * whether a lookup runs. A stale answer starts /usr/libexec/cortex-isp in
 * the background (args: what it gets after the key), unless one runs
 * already or the last attempt for the same key was less than RETRY ago.
 * The attempt file names the key it was for: after a reboot the first
 * lookup can run before the WAN is up (through another gateway); the WAN
 * coming up must not wait.
 */
function lookup(p, key, args) {
	let c = null;

	try { c = json(readfile(p.out) ?? 'null'); }
	catch (e) { c = null; }

	/* a helper that died leaves the marker; it gives up after isp.TIMEOUT anyway */
	const rs = stat(p.run), tried = stat(p.attempt);
	let pending = rs != null && time() - rs.mtime < isp.RUNNING;
	const stale = !c || c.key != key || time() - (c.time ?? 0) > isp.MAX_AGE || (c.asn == null && time() - (c.time ?? 0) > isp.RETRY);

	if (key && stale && !pending && (!tried || time() - tried.mtime > isp.RETRY || readfile(p.attempt) != key)) {
		if (!private_dir(isp.DIR))
			return { c: c && c.key == key ? c : null, pending: false };
		writefile(p.attempt, key);
		writefile(p.run, '');
		system(`/usr/libexec/cortex-isp '${replace(key, /[^A-Za-z0-9._\/:-]/g, '')}'${args ?? ''} >/dev/null 2>&1 &`);
		pending = true;
	}

	return { c: c && c.key == key ? c : null, pending };
}

const methods = {
	status: {
		call: function() {
			if (!enabled())
				return { enabled: false, asn: null, name: null, country: null, time: null, error: null, pending: false };

			const u = uplink();
			const result = lookup(isp.paths(), uplink_key(),
				u && valid_netdev(u.dev) ? ` '${u.dev}' 4 uplink` : null);
			const c = result.c, pending = result.pending;

			return { enabled: true, asn: c?.asn ?? null, name: c?.name ?? null, country: c?.country ?? null,
				time: c?.time ?? null, error: c?.error ?? null, pending };
		}
	},

	wans: {
		args: { interfaces: [] },
		call: function(req) {
			const want = filter(req.args?.interfaces ?? [], (n) => type(n) == 'string');

			if (!enabled())
				return { enabled: false, wans: {} };

			const u = connect();
			let d = u?.call('network.interface', 'dump')?.interface ?? [];

			u?.disconnect();

			const up_dev = uplink()?.dev;
			const out = {}, seen = {};

			/* one lookup per device (usb and usb6 share usbwan): IPv4 first */
			d = sort([ ...d ], (a, b) => (length(b['ipv4-address'] ?? []) > 0) - (length(a['ipv4-address'] ?? []) > 0));

			for (let i in d) {
				const dev = i.l3_device ?? i.device;
				const routes = i.route ?? [];
				const v4 = filter(routes, (r) => r.target == '0.0.0.0' && +r.mask == 0)[0] && i['ipv4-address']?.[0]?.address;
				const v6 = filter(routes, (r) => r.target == '::' && +r.mask == 0)[0] &&
					filter(i['ipv6-address'] ?? [], (a) => !match(a.address, /^fe[89ab][0-9a-f]:/i))[0]?.address;

				if (!(i.interface in want) || !i.up || !dev || dev == up_dev || seen[dev] || !valid_netdev(dev) || (!v4 && !v6))
					continue;
				seen[dev] = true;

				const result = lookup(isp.paths(dev), `${dev}/${v4 || v6}`, ` '${dev}' ${v4 ? 4 : 6}`);
				const c = result.c, pending = result.pending;

				out[i.interface] = { asn: c?.asn ?? null, name: c?.name ?? null, error: c?.error ?? null, pending };
			}

			return { enabled: true, wans: out };
		}
	},

	set_settings: {
		args: { enabled: false },
		call: function(req) {
			if (req.args?.enabled === true) {
				mkdir('/etc/cortex');
				writefile(CONSENT, '1');
			} else {
				unlink(CONSENT);
				if (private_dir(isp.DIR))
					for (let f in lsdir(isp.DIR) ?? [])
						if (match(f, isp.CLEAN))
							unlink(`${isp.DIR}/${f}`);
			}

			return { enabled: enabled() };
		}
	}
};

return { 'cortex.isp': methods };
