'use strict';
'require baseclass';
'require rpc';
'require ui';
'require dom';
// Modified by EasyWRT on 2027-01-01.
/*
 * Shows one small bar on the new address after the router moved its LAN
 * address: Keep this address or Undo and go back. Loaded on every signed-in
 * page, so it also appears after signing in again on the new address.
 */

const callStatus = rpc.declare({ object: 'cortex.wan', method: 'rollback_status' });
const callUndo = rpc.declare({ object: 'cortex.wan', method: 'rollback_undo' });
const callConfirm = rpc.declare({ object: 'cortex.wan', method: 'rollback_confirm' });

const HOST_RE = /^[A-Za-z0-9.-]+(:\d+)?$/;

function origin(host) {
	const proto = String(location.protocol || 'http:').replace(/:$/, '');
	return `${proto}://${host}`;
}

function urlAt(host) {
	const stay = `${location.pathname || '/'}${location.search || ''}${location.hash || ''}`;
	return new URL(stay, origin(host)).href;
}

function wait(ms) {
	return new Promise((ok) => window.setTimeout(ok, ms));
}

function removeBar() {
	const old = document.querySelector('.u-keepbar-wrap');
	if (old)
		old.remove();
}

function buildState() {
	let state = null;
	let status = null;
	let wrap = null;
	let timer = null;
	let left = null;
	let buttons = null;
	let noticeShown = false;

	const clearTimer = () => {
		if (timer) {
			window.clearTimeout(timer);
			timer = null;
		}
	};

	const showError = (text) => {
		if (!status)
			return;
		status.className = 'u-keepbar-msg u-bad';
		dom.content(status, text);
		if (buttons)
			buttons.querySelectorAll('button').forEach((b) => { b.disabled = false; });
		if (state && wrap && !timer)
			tick();
	};

	const finish = (text) => {
		clearTimer();
		if (status) {
			status.className = 'u-keepbar-msg';
			dom.content(status, text);
		}
		if (left)
			dom.content(left, '');
		if (buttons)
			buttons.hidden = true;
		window.setTimeout(removeBar, 1500);
	};

	const keep = async () => {
		clearTimer();
		if (buttons)
			buttons.querySelectorAll('button').forEach((b) => { b.disabled = true; });
		dom.content(left, _('Saving this address…'));
		const r = await callConfirm().catch((err) => ({ ok: false, error: err?.message }));
		if (r && r.ok === true) {
			for (let i = 0; i < 8; i++) {
				await wait(300);
				const st = await callStatus().catch(() => null);
				if (st && st.ok === true && st.active === false) {
					finish(_('New address kept.'));
					return;
				}
			}
			showError(_('Could not check whether this address was kept. Reload this page to check again, or press Undo to go back.'));
			return;
		}
		showError(_('This address is not kept yet. Try again, or undo to go back to the old address.'));
	};

	const openOld = async (oldHost) => {
		const oldUrl = urlAt(oldHost);
		dom.content(left, _('Waiting for %s …').format(oldUrl));
		const proto = String(location.protocol || 'http:').replace(/:$/, '');
		for (let i = 0; i < 30; i++) {
			const up = typeof ui.pingDevice == 'function'
				? await ui.pingDevice(proto, oldHost).then(() => true, () => false)
				: true;
			if (up) {
				location.assign(oldUrl);
				return true;
			}
			await wait(2000);
		}
		return false;
	};

	const undo = async () => {
		clearTimer();
		if (buttons)
			buttons.querySelectorAll('button').forEach((b) => { b.disabled = true; });
		dom.content(left, _('Putting the old settings back…'));
		let res = null;
		try { res = await callUndo(); } catch (err) { res = { ok: false, error: err?.message }; }
		if (!res || res.ok !== true) {
			showError(res?.error || _('Could not put the old settings back.'));
			return;
		}
		const oldHost = res.from || state.from;
		if (!oldHost || !HOST_RE.test(oldHost)) {
			showError(_('Could not reach the old address. Wait a moment, then open %s.').format(origin(state.from) + '/'));
			return;
		}
		const reached = await openOld(oldHost);
		if (!reached)
			showError(_('Could not reach the router at %s. Check the cable or Wi-Fi, then open that address.').format(urlAt(oldHost)));
	};

	const back = async () => {
		clearTimer();
		if (buttons)
			buttons.hidden = true;
		const oldHost = state.from;
		dom.content(left, _('Time is up. The old address is coming back. Waiting for %s …').format(urlAt(oldHost)));
		const proto = String(location.protocol || 'http:').replace(/:$/, '');
		for (let i = 0; i < 30; i++) {
			const up = typeof ui.pingDevice == 'function'
				? await ui.pingDevice(proto, oldHost).then(() => true, () => false)
				: true;
			if (up) {
				location.assign(urlAt(oldHost));
				return;
			}
			await wait(2000);
		}
		dom.content(left, _('Could not reach the router at %s. Check the cable or Wi-Fi, then open that address.').format(urlAt(oldHost)));
	};

	const tick = () => {
		if (!wrap)
			return;
		const n = Math.max(0, Math.ceil((state.deadline - Date.now()) / 1000));
		dom.content(left, _('%d seconds left').format(n));
		if (n <= 0) {
			back();
			return;
		}
		timer = window.setTimeout(tick, 1000);
	};

	const start = (data) => {
		const from = data?.from;
		if (!data || data.ok !== true || data.active !== true || !from || !HOST_RE.test(from))
			return;
		if (from.toLowerCase() == location.host.toLowerCase())
			return;
		removeBar();
		const remaining = +data.remaining || 0;
		if (remaining <= 0)
			return;
		state = data;
		state.deadline = Date.now() + remaining * 1000;

		status = E('div', { 'class': 'u-keepbar-msg' }, [
			E('strong', {}, [ _('Keep the new address?') ]),
			E('span', {}, [ _('This page opened at %s. The old address was %s. If you do not keep the change, the old settings come back by themselves. Keep or undo this before you apply other settings.').format(origin(location.host) + '/', origin(from) + '/') ])
		]);
		left = E('span', { 'class': 'u-keepbar-left', 'aria-live': 'polite' });
		buttons = E('div', { 'class': 'u-keepbar-actions' }, [
			E('button', { 'class': 'btn cbi-button-positive important', 'type': 'button', 'click': keep }, [ _('Keep this address') ]),
			E('button', { 'class': 'btn cbi-button-negative', 'type': 'button', 'click': undo }, [ _('Undo') ])
		]);
		wrap = E('div', { 'class': 'u-keepbar-wrap' }, [
			E('div', { 'class': 'u-keepbar', 'role': 'status' }, [ status, left, buttons ])
		]);

		const main = document.getElementById('u-main');
		const content = document.getElementById('maincontent');
		if (main && content)
			main.insertBefore(wrap, content);
		else if (content?.parentNode)
			content.parentNode.insertBefore(wrap, content);
		else
			(document.body || document.documentElement).prepend(wrap);

		tick();
	};

	const check = async () => {
		if (wrap && !wrap.isConnected) {
			wrap = null;
			clearTimer();
		}
		const st = await callStatus().catch(() => null);
		if (st && st.ok === true && st.active === false && st.notice && !noticeShown) {
			noticeShown = true;
			ui.addNotification(null, E('p', {}, [ st.notice ]), 'warning');
		}
		if (!st || st.ok !== true || st.active !== true) {
			removeBar();
			clearTimer();
			return;
		}
		if (!wrap || !wrap.isConnected) {
			start(st);
			return;
		}
		/* Keep the countdown close to the router's clock. */
		state.deadline = Date.now() + (+st.remaining || 0) * 1000;
		if (!timer)
			tick();
	};

	return { check, removeBar, clearTimer };
}

const pending = buildState();

if (typeof window !== 'undefined' && window.addEventListener)
	window.addEventListener('pagehide', () => { pending.clearTimer(); });

if (typeof document !== 'undefined') {
	if (document.readyState == 'loading')
		document.addEventListener('DOMContentLoaded', () => { pending.check(); });
	else
		pending.check();
}

const Pending = baseclass.extend({});
Pending.check = pending.check;
Pending.removeBar = pending.removeBar;
Pending.clearTimer = pending.clearTimer;
return Pending;
