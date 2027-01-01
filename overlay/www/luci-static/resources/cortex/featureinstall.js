'use strict';
'require baseclass';
'require rpc';
'require ui';

/*
 * Review and install the OpenWrt packages one add-on feature needs.
 * Nothing is installed until the user confirms the reviewed list.
 * Licensed to the public under the Apache License 2.0.
 */

const callReview = rpc.declare({ object: 'easywrt.addons', method: 'feature_review', params: [ 'feature' ], reject: true });
const callApply = rpc.declare({ object: 'easywrt.addons', method: 'feature_apply', params: [ 'feature', 'confirm' ], reject: true });
const callJobStatus = rpc.declare({ object: 'easywrt.addons', method: 'job_status', params: [ 'id' ], reject: true });

function waitJob(id) {
	return new Promise((resolve) => {
		let n = 0, failed = 0;
		const poll = () => {
			callJobStatus(id).then((raw) => {
				const job = raw && raw.job ? raw.job : raw;
				if (job?.done === true) return resolve(job);
				failed = 0;
				if (++n >= 150) return resolve({ done: true, ok: false, reason: _('The change is still running. Refresh the page to check the result.') });
				window.setTimeout(poll, 600);
			}).catch(() => {
				if (++failed >= 5) return resolve({ done: true, ok: false, reason: _('Could not check whether the change finished. Refresh the page before trying again.') });
				window.setTimeout(poll, 600);
			});
		};
		poll();
	});
}

function str(v) {
	return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

function sizeText(kb) {
	if (!Number.isFinite(kb)) return '';
	return kb >= 1024 ? `${(kb / 1024).toFixed(kb >= 10240 ? 0 : 1)} MB` : `${Math.round(kb)} KB`;
}

function failure(job) {
	const blockers = Array.isArray(job?.blockers) ? job.blockers : [];
	return String(job?.reason || blockers[0] || _('The router did not install the packages.'));
}

function reviewInstall(feature, label) {
	return Promise.resolve(callReview(feature)).then((r) => new Promise((resolve) => {
		if (!r || typeof r !== 'object') {
			ui.addNotification(null, E('p', {}, [ _('Could not check the packages needed for %s.').format(label) ]), 'error');
			return resolve({ ok: false });
		}
		const missing = Array.isArray(r.missing) ? r.missing : [];
		const blockers = Array.isArray(r.blockers) ? r.blockers : [];
		let done = false;
		const finish = (result) => {
			if (done) return;
			done = true;
			ui.hideModal();
			resolve(result);
		};
		const status = E('p', { class: 'u-muted', role: 'status', style: 'margin:12px 0 0' });
		const cancel = E('button', { type: 'button', class: 'btn', click: () => finish({ ok: false }) }, [ _('Cancel') ]);
		const confirm = E('button', { type: 'button', class: 'btn primary', disabled: r.can_apply === true ? null : '',
			click: () => {
				if (done || r.can_apply !== true) return;
				confirm.disabled = cancel.disabled = true;
				status.className = 'u-muted';
				status.textContent = _('Installing %s…').format(label);
				callApply(feature, true).then((a) => {
					if (!a || a.ok !== true) throw new Error(failure(a));
					const job = a.job || a;
					return job?.id ? waitJob(job.id) : job;
				}).then((job) => {
					if (!job || job.ok !== true) throw new Error(failure(job));
					finish({ ok: true });
				}).catch((e) => {
					status.className = 'u-bad';
					status.textContent = e?.message || _('The router did not install the packages.');
					confirm.disabled = cancel.disabled = false;
				});
			} }, [ _('Install %s').format(label) ]);
		const info = Array.isArray(r.package_info) && r.package_info.length
			? r.package_info : (missing.length ? missing : [ label ]).map((name) => ({ name }));
		ui.showModal(_('Install %s?').format(label), [
			E('div', {}, [
				E('p', {}, [ _('These OpenWrt packages are needed and will be installed:') ]),
				E('ul', {}, info.map((p) => E('li', {}, [
					str(p.name) || str(p) || '',
					sizeText(p.size_kb) ? ' (' + sizeText(p.size_kb) + ')' : ''
				]))),
				blockers.length ? E('p', { class: 'u-warn' }, [ blockers.join(' ') ]) : '',
				!r.can_apply && r.reason ? E('p', { class: 'u-warn' }, [ String(r.reason) ]) : '',
				status,
				E('div', { class: 'button-row' }, [ cancel, confirm ])
			])
		]);
		requestAnimationFrame(() => (r.can_apply === true ? confirm : cancel).focus());
	})).catch(() => {
		ui.addNotification(null, E('p', {}, [ _('Could not check the packages needed for %s.').format(label) ]), 'error');
		return { ok: false };
	});
}

return baseclass.extend({ reviewInstall });
