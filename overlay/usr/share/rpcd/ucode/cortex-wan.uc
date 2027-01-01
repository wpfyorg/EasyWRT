// Modified by EasyWRT on 2026-12-20; based on luci-cortex by dtechterminal.
// cortex.wan: user-requested MTU test, read-only ACME certificate metadata,
// and the saved copy for changes that can cut off the browser.
'use strict';

import { readfile, popen, access, stat, mkdir, writefile, rename, unlink, chmod } from 'fs';
import { cursor } from 'uci';
import { valid_netdev } from 'cortex.netdev';

const IFACE = /^[A-Za-z0-9_.-]{1,32}$/;

/* Detect MTU: who it pings, in this order */
const MTU_TARGETS = [ '1.1.1.1', '8.8.8.8', '9.9.9.9' ];

/* ACME public certificate locations. */
const ACME_DIR = '/etc/ssl/acme';
const cert_paths = (d) => ({ crt: `${ACME_DIR}/${d}.fullchain.crt`, key: `${ACME_DIR}/${d}.key` });

const RB_DIR = '/etc/cortex-rollback';
const RB_ARCHIVE = RB_DIR + '/config.tar.gz';
const RB_PENDING = RB_DIR + '/pending';
const RB_BOOT_ID = '/proc/sys/kernel/random/boot_id';
const RB_START = '/usr/share/easywrt/cortex-rollback.sh';
const RB_ROOT = '00000000000000000000000000000000';

function clean_host(h) {
	h = trim(h ?? '');
	if (!match(h, /^[A-Za-z0-9.-]+(:\d+)?$/)) return '';
	return h;
}

function read_pending() {
	const raw = readfile(RB_PENDING);
	if (raw == null) return null;
	const lines = split(raw, '\n');
	const token = trim(lines[0] ?? '');
	const boot = trim(lines[1] ?? '');
	const end = int(trim(lines[2] ?? ''));
	const from = clean_host(lines[3] ?? '');
	const old_sid = trim(lines[5] ?? '');
	const sid = trim(lines[4] ?? '');
	if (!match(token, /^[0-9a-f-]+$/) || !match(boot, /^[0-9a-f-]+$/) || !end) return null;
	return { token: token, boot: boot, end: end, from: from, sid: match(old_sid, /^[0-9a-fA-F]{16,64}$/) ? old_sid : sid };
}

function pending_active() {
	const p = read_pending();
	if (!p || !access(RB_ARCHIVE)) return null;
	const boot = trim(readfile(RB_BOOT_ID) ?? '');
	if (!boot || p.boot != boot || p.end <= time()) return null;
	return p;
}

function new_token() {
	let token = '';
	try { token = trim(readfile('/proc/sys/kernel/random/uuid') ?? ''); } catch (e) {}
	if (!match(token, /^[0-9a-f-]+$/)) token = sprintf('%x', time());
	return token;
}

function sh(cmd) {
	const p = popen(`${cmd} 2>&1`, 'r');
	if (!p) return { code: -1, out: '' };
	const out = p.read('all') ?? '';
	return { code: p.close(), out };
}

const q = (s) => `'${replace(s, "'", "'\\''")}'`;

function dfping() {
	for (let p in [ '/usr/bin/ping', '/bin/ping', '/usr/sbin/ping' ]) {
		if (!access(p, 'x')) continue;
		const r = sh(`${p} -M do -c 1 -W 1 -s 100 127.0.0.1`);
		if (!match(r.out, /invalid option|unrecognized option|usage/i)) return p;
	}
	return null;
}


const methods = {
	mtu_probe: {
		args: { iface: '' },
		call: function(req) {
			const ifc = req.args?.iface ?? '';
			if (!match(ifc, IFACE)) return { ok: false, error: 'Unknown connection.' };

			let st = null;
			try { st = json(sh(`ifstatus ${q(ifc)}`).out); } catch (e) {}
			const dev = st?.l3_device ?? st?.device;
			if (!st?.up || !valid_netdev(dev))
				return { ok: false, error: 'The connection is not up.' };

			const ping = dfping();
			if (!ping) return { ok: false, error: 'This firmware has no ping with "don\'t fragment" (iputils-ping).' };

			const devmtu = +(trim(readfile(`/sys/class/net/${dev}/mtu`) ?? '1500')) || 1500;
			const ok = (target, mtu) => sh(`${ping} -M do -c 1 -W 1 -s ${mtu - 28} -I ${q(dev)} ${target}`).code == 0;

			let target = null;
			for (let t in MTU_TARGETS)
				if (ok(t, 576) || ok(t, 576)) { target = t; break; }
			if (!target) return { ok: false, error: `No answer from ${join(', ', slice(MTU_TARGETS, 0, -1))} or ${MTU_TARGETS[-1]} through this connection.` };

			let lo = 576, hi = devmtu;
			if (ok(target, hi))
				lo = hi;
			else
				while (hi - lo > 1) {
					const mid = int((lo + hi) / 2);
					/* a lost reply is not "too big": try twice */
					if (ok(target, mid) || ok(target, mid)) lo = mid; else hi = mid;
				}

			return { ok: true, mtu: lo, device: dev, device_mtu: devmtu, target };
		}
	},

	rollback_arm: {
		args: { timeout: 90, from: '', sid: '' },
		call: function(req) {
			const sid = trim(req.args?.sid ?? '');
			if (!match(sid, /^[0-9a-fA-F]{16,64}$/))
				return { ok: false, error: 'Could not save the current settings. Nothing was changed.' };
			const boot = trim(readfile(RB_BOOT_ID) ?? '');
			if (!match(boot, /^[0-9a-f-]+$/))
				return { ok: false, error: 'Could not save the current settings. Nothing was changed.' };
			const now = time();
			const prev = pending_active();
			if (prev)
				return { ok: false, error: 'An earlier change is still waiting for confirmation. Restart the router before making another.' };
			/* Remove any stale copy left by an earlier change. */
			unlink(RB_ARCHIVE); unlink(RB_PENDING);
			unlink(RB_ARCHIVE + '.tmp'); unlink(RB_PENDING + '.tmp');
			system([ '/bin/rm', '-rf', RB_DIR + '/restore.tmp' ]);

			if (!mkdir(RB_DIR, 0o700) && !stat(RB_DIR)) {
				return { ok: false, error: 'Could not save the current settings. Nothing was changed.' };
			}
			chmod(RB_DIR, 0o700);

			const tmp = RB_ARCHIVE + '.tmp';
			if (system([ '/bin/tar', '-czf', tmp, '-C', '/', 'etc/config' ]) != 0 ||
			    !chmod(tmp, 0o600) || system('sync') != 0 || !rename(tmp, RB_ARCHIVE)) {
				unlink(tmp);
				return { ok: false, error: 'Could not save the current settings. Nothing was changed.' };
			}

			let timeout = int(req.args?.timeout ?? 90);
			if (timeout < 1) timeout = 90;
			if (timeout > 600) timeout = 600;
			const token = new_token();
			const from = clean_host(req.args?.from);
			const ptmp = RB_PENDING + '.tmp';
			if (writefile(ptmp, token + '\n' + boot + '\n' + (now + timeout) + '\n' + from + '\n' + sid + '\n') == null || !chmod(ptmp, 0o600) ||
			    system('sync') != 0 || !rename(ptmp, RB_PENDING)) {
				unlink(ptmp); unlink(RB_ARCHIVE); unlink(RB_PENDING);
				return { ok: false, error: 'Could not save the current settings. Nothing was changed.' };
			}

			const cmd = '/usr/bin/setsid /bin/sh ' + RB_START + ' ' + token + ' ' + timeout + ' </dev/null >/dev/null 2>&1 &';
			if (system(cmd) != 0) {
				unlink(RB_PENDING); unlink(RB_ARCHIVE);
				return { ok: false, error: 'Could not start the safety timer. Nothing was changed.' };
			}
			return { ok: true };
		}
	},

	rollback_status: {
		args: {},
		call: function(req) {
			const p = pending_active();
			if (!p || !p.from || !match(p.sid, /^[0-9a-fA-F]{16,64}$/))
				return { ok: true, active: false };
			const remaining = p.end - time();
			if (remaining <= 0)
				return { ok: true, active: false };
			return { ok: true, active: true, from: p.from, remaining: remaining };
		}
	},

	rollback_confirm: {
		args: {},
		call: function(req) {
			const p = pending_active();
			/* Also confirmed from the same address by the page that applied it. */
			if (!p || !match(p.sid, /^[0-9a-fA-F]{16,64}$/))
				return { ok: false, error: 'There is nothing to keep. The old settings have already come back or are about to.' };
			const confirm = { ubus_rpc_session: p.sid };
			const script = 'ubus call uci confirm ' + q(sprintf('%J', confirm)) + ' >/dev/null 2>&1 && rm -f ' + RB_PENDING + ' ' + RB_ARCHIVE;
			const cmd = '/usr/bin/setsid /bin/sh -c ' + q(script) + ' </dev/null >/dev/null 2>&1 &';
			if (system(cmd) != 0)
				return { ok: false, error: 'Could not keep the change. Try again, or undo to go back to the old address.' };
			return { ok: true };
		}
	},

	rollback_undo: {
		args: {},
		call: function(req) {
			const p = pending_active();
			if (!p || !p.from || !match(p.sid, /^[0-9a-fA-F]{16,64}$/))
				return { ok: false, error: 'There is nothing to undo.' };
			const rollback = { ubus_rpc_session: p.sid };
			const clear = { ubus_rpc_session: RB_ROOT, values: { rollback: {} } };
			const script = 'sleep 1; ubus call uci rollback ' + q(sprintf('%J', rollback)) + ' >/dev/null 2>&1; ubus call session set ' + q(sprintf('%J', clear)) + ' >/dev/null 2>&1';
			const cmd = '/usr/bin/setsid /bin/sh -c ' + q(script) + ' </dev/null >/dev/null 2>&1 &';
			if (system(cmd) != 0)
				return { ok: false, error: 'Could not put the old settings back. They will return when the time runs out.' };
			return { ok: true, from: p.from };
		}
	},

	certs: {
		args: { paths: false },
		call: function(req) {
			if (req.args?.paths)
				return { dir: ACME_DIR, ...cert_paths('%s') };
			const c = cursor();
			c.load('acme');
			const out = [];
			c.foreach('acme', 'cert', (s) => {
				const d = type(s.domains) == 'array' ? s.domains[0] : s.domains;
				if (!d || !match(d, /^[A-Za-z0-9_.*-]+$/)) return;
				const p = cert_paths(d), f = p.crt;
				let expires = null, issuer = null;
				if (access(f)) {
					const r = sh(`openssl x509 -noout -enddate -issuer -in ${q(f)}`);
					const e = match(r.out, /notAfter=(.*)/), o = match(r.out, /O ?= ?([^,\n]+)/);
					expires = e ? e[1] : null;
					issuer = o ? o[1] : null;
				}
				push(out, { section: s['.name'], domain: d, server: s.acme_server ?? 'letsencrypt', enabled: s.enabled != '0',
					exists: !!access(f), expires, issuer, web: s.cortex_web == '1', manual: s.cortex_manual == '1', crt: p.crt, key: p.key });
			});
			return { certs: out, dir: ACME_DIR, log: [] };
		}
	}
};

return { 'cortex.wan': methods };
