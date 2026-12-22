'use strict';
'require baseclass';
'require fs';
'require dom';

const repo = 'https://raw.githubusercontent.com/wpfyorg/EasyWRT/';
const pkg = 'luci-theme-easywrt';
const version = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})-r(\d{1,5})$/;
function installed(text) {
	if (text.trim().startsWith('[')) return JSON.parse(text).find(item => item.name === pkg)?.version;
	const entry = text.split(/\r?\n\r?\n/).find(p => /^Package: luci-theme-easywrt\s*$/m.test(p));
	return entry?.match(/^Version: (\S+)/m)?.[1];
}
function release(text, apk, current) {
	const before = version.exec(current);
	if (!before || text.length > 4096) throw new Error();
	const pattern = apk ? /^([0-9a-f]{64})  (luci-theme-easywrt-([\d.]+-r\d+)\.apk)$/ : /^([0-9a-f]{64})  (luci-theme-easywrt_([\d.]+-r\d+)_all\.ipk)$/;
	const matches = text.trim().split(/\r?\n/).map(line => pattern.exec(line)).filter(Boolean);
	if (matches.length !== 1) throw new Error();
	const [, digest, filename, latest] = matches[0], after = version.exec(latest);
	if (!after) throw new Error();
	const diff = after.slice(1).map((n, i) => Number(n) - Number(before[i + 1])).find(n => n !== 0);
	return { current, latest, newer: diff > 0, filename, digest, url: repo + 'v' + latest + '/packages/' + filename };
}
async function get(url) {
	const signal = new AbortController(), timer = setTimeout(() => signal.abort(), 20000);
	try {
		const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store', signal: signal.signal });
		if (!response.ok) throw new Error();
		return await response.arrayBuffer();
	} finally { clearTimeout(timer); }
}
async function openwrt(devices) {
	const root = 'https://downloads.openwrt.org/';
	const json = async path => JSON.parse(new TextDecoder().decode(await get(root + path)));
	const list = await json('.versions.json');
	const patch = /^(\d{2}\.\d{2})\.(0|[1-9]\d{0,2})$/;
	const versions = [list.stable_version, list.oldstable_version].filter(v => patch.test(v));
	if (!versions.length) throw new Error();

	// One index per release and target. Never send names, addresses or board IDs.
	const indexes = new Map(), updates = new Map();
	let failed = false;
	await Promise.all(devices.map(async ({ id, current, target, board }) => {
		const before = patch.exec(current);
		if (!before || !board || !/^[a-z0-9_-]+\/[a-z0-9_-]+$/.test(target)) return;
		const latest = versions.find(v => v.startsWith(before[1] + '.') && +v.split('.')[2] > +before[2]);
		if (!latest) return;
		const path = `releases/${latest}/targets/${target}/profiles.json`;
		if (!indexes.has(path)) indexes.set(path, json(path));
		try {
			const index = await indexes.get(path);
			if (index.target !== target || index.version_number !== latest) throw new Error();
			if (Object.values(index.profiles).some(p => Array.isArray(p.supported_devices) && p.supported_devices.includes(board) &&
				p.images?.some(image => image.type === 'sysupgrade')))
				updates.set(id, { current, target, board, latest });
		} catch { failed = true; }
	}));
	return { updates, failed };
}
async function download(r) {
	const bytes = await get(r.url);
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
	if (Array.from(hash, b => b.toString(16).padStart(2, '0')).join('') !== r.digest) throw new Error();
	const href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
	E('a', { href, download: r.filename }).click();
	setTimeout(() => URL.revokeObjectURL(href), 30000);
}
function check() {
	const result = E('div', { role: 'status' }, [_('Checking…')]);
	async function run() {
		try {
			const local = installed(await fs.exec_direct('/usr/libexec/package-manager-call', ['list-installed']));
			const r = release(new TextDecoder().decode(await get(repo + 'main/packages/SHA256SUMS')), L.hasSystemFeature('apk'), local);
			if (!r.newer) { result.textContent = _('Installed: %s. No newer package published.').format(local); return; }
			const info = E('p', {}, [r.current + ' → ' + r.latest]);
			const save = E('button', { type: 'button', class: 'btn', click: async () => {
				save.disabled = true;
				try { await download(r); info.textContent = _('Checksum verified. Upload the package in Software.'); }
				catch { info.textContent = _('Download or checksum verification failed.'); }
				finally { save.disabled = false; }
			} }, [_('Download and verify')]);
			dom.content(result, [info, window.crypto?.subtle ? save : E('p', {}, [_('Use HTTPS or a local tunnel to verify the download.')])]);
		} catch { result.textContent = _('Could not check the installed version or release.'); }
	}
	run();
	return result;
}
return baseclass.extend({ installed, release, check, openwrt });
