const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

const flush = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise(setImmediate); };
const waitFor = async (check, timeoutMs = 2000) => {
	const end = Date.now() + timeoutMs;
	for (;;) {
		const value = check();
		if (value) return value;
		if (Date.now() > end) throw new Error('timed out waiting for condition');
		await new Promise((r) => setTimeout(r, 5));
	}
};

function setup(opts = {}) {
	const { window } = new JSDOM('<!doctype html><html><body></body></html>', {
		url: 'https://router.test/management#backups',
		runScripts: 'outside-only'
	});
	const { document } = window;
	window.HTMLElement.prototype.scrollIntoView = () => {};
	window.String.prototype.format = function (...args) { return this.replace(/%[sd]/g, () => args.shift()); };

	function E(tag, attrs, children = []) {
		const el = document.createElement(tag);
		for (const [key, val] of Object.entries(attrs || {})) {
			if (typeof val === 'function') el.addEventListener(key, val);
			else if (val != null && val !== false) {
				el.setAttribute(key, val === true ? '' : val);
				if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'hidden')
					el[key] = true;
			}
		}
		const add = (item) => {
			if (item == null || item === false) return;
			if (Array.isArray(item)) return item.forEach(add);
			if (item instanceof window.Node) return el.appendChild(item);
			el.appendChild(document.createTextNode(String(item)));
		};
		add(children);
		return el;
	}

	const calls = { list: 0, create: [], download: [], delete: [], inspect: [], restore: [] };
	const handlers = opts.handlers || {};
	const modal = document.createElement('dialog');
	const createdBlobs = [];
	const revokedUrls = [];
	const clickedDownloads = [];
	const scheduledRevokes = [];

	const OrigBlob = window.Blob;
	window.Blob = class extends OrigBlob {
		constructor(parts, options) {
			super(parts, options);
			this._parts = parts;
		}
	};
	window.URL.createObjectURL = (blob) => {
		createdBlobs.push(blob);
		return `blob:test/${createdBlobs.length}`;
	};
	window.URL.revokeObjectURL = (url) => { revokedUrls.push(url); };
	window.HTMLAnchorElement.prototype.click = function () {
		if (opts.onAnchorClick) opts.onAnchorClick(this);
		clickedDownloads.push({ href: this.getAttribute('href'), download: this.getAttribute('download') });
	};
	const origSetTimeout = window.setTimeout;
	window.setTimeout = (fn, ms) => {
		if (opts.captureTimers) {
			scheduledRevokes.push({ fn, ms });
			return scheduledRevokes.length;
		}
		return origSetTimeout(fn, ms);
	};

	const rpcDeclare = ({ object, method }) => {
		if (object === 'easywrt.backup') {
			if (opts.missingRpc) return null;
			if (method === 'list') return async () => {
				calls.list++;
				if (handlers.list) return handlers.list(calls.list);
				return { ok: true, snapshots: opts.snapshots || [], max_snapshots: 5, free_kb: 2048 };
			};
			if (method === 'create') return async (note) => {
				calls.create.push(note);
				if (handlers.create) return handlers.create(note);
				return { ok: true, snapshot: { id: '20261228-210500', created: 1798491900, size: 4096, note } };
			};
			if (method === 'download') return async (id) => {
				calls.download.push(id);
				if (handlers.download) return handlers.download(id);
				return { ok: true, filename: `backup-${id}.tar.gz`, data_b64: Buffer.from('tar-gz-bytes').toString('base64') };
			};
			if (method === 'delete') return async (id) => {
				calls.delete.push(id);
				if (handlers.delete) return handlers.delete(id);
				return { ok: true };
			};
			if (method === 'inspect') return async (id) => {
				calls.inspect.push(id);
				if (handlers.inspect) return handlers.inspect(id);
				return { ok: true, snapshot: {
					id, created: 1798488000, size: 12345, note: 'Initial setup',
					model: 'jiorouter,ax6000-jidu6811', model_name: 'JioRouter AX6000',
					version: 'OpenWrt 24.10.0', address: '192.168.8.1',
					files: [ 'etc/config/network', 'etc/config/system' ]
				} };
			};
			if (method === 'restore') return async (id) => {
				calls.restore.push(id);
				if (handlers.restore) return handlers.restore(id);
				return { ok: true, reboot: true, backup_id: '20261228-210500' };
			};
		}
		if (object === 'easywrt' && method === 'dependencies') return async () => ({ missing: {} });
		if (object === 'easywrt.addons' && method === 'inventory') return async () => ({ mode: 'core', capabilities: {}, packages: [] });
		return null;
	};

	const env = {
		E, _: (s) => s, view: { extend: (x) => x },
		rpc: { declare: rpcDeclare },
		fs: { exec_direct: async (path, args, type) => {
			calls.backup = [path, args.length, type];
			return handlers.backup ? handlers.backup() : new window.Blob(['archive']);
		} },
		ui: {
			addNotification: (_, node) => document.body.append(node),
			showModal: (title, children) => { modal.replaceChildren(title, ...children); document.body.append(modal); },
			hideModal: () => modal.remove()
		},
		baseclass: { extend: (x) => x.__init__ ? Object.assign(function (...args) { x.__init__.apply(this, args); }, { prototype: x }) : x },
		dom: { content: (el, children) => el.replaceChildren(...[children].flat()) },
		data: { icon: (name) => { const span = document.createElement('span'); span.className = 'cx-icon'; span.dataset.icon = name; return span; }, store: () => null, fmtBytes: (n) => `${n} B` },
		uci: { sections: () => [], get: () => null },
		L: {
			env: { cgi_base: '/cgi-bin' },
			resolveDefault: (p, fb) => Promise.resolve(p).catch(() => fb),
			url: (s) => '/' + s,
			toArray: (v) => v == null ? [] : Array.isArray(v) ? v : [ v ]
		},
		requestAnimationFrame: (fn) => window.queueMicrotask(fn)
	};

	const load = (name) => window.Function(...Object.keys(env), fs.readFileSync(`overlay/www/luci-static/resources/${name}.js`, 'utf8'))(...Object.values(env));
	env.set = load('cortex/set');
	const view = load('view/cortex/set/management');
	const loaded = [
		null, null, {}, [], {}, {}, null, {}, null,
		true, true, { mode: 'core', capabilities: {}, packages: [] },
		opts.writable !== false
	];
	document.body.append(view.render(loaded));
	return { window, document, view, calls, createdBlobs, revokedUrls, clickedDownloads, scheduledRevokes };
}

test('keeps existing Download backup and Restore from backup actions intact alongside Saved snapshots', async () => {
	const h = setup({
		snapshots: [ { id: '20261228-200000', created: 1798488000, size: 12345, note: 'Initial setup' } ]
	});
	await flush();

	const sec = h.document.querySelector('[data-sec="backups"]');
	assert.ok(sec);
	assert.ok(sec.querySelector('a[href="/admin/system/flash"]'));

	sec.querySelector('button').click();
	await flush();
	assert.deepEqual(h.calls.backup, [ '/usr/libexec/easywrt-backup', 0, 'blob' ]);
	assert.deepEqual(h.clickedDownloads, [ { href: 'blob:test/1', download: 'backup.tar.gz' } ]);

	assert.match(sec.textContent, /Saved snapshots/);
	assert.match(sec.textContent, /Up to 5 configuration snapshots can be saved on router flash\./);
	assert.match(sec.textContent, /Snapshots include passwords and keys\./);
	assert.match(sec.textContent, /Initial setup/);
	assert.match(sec.textContent, /12345 B/);
});

test('writable session creates, downloads (Blob), and deletes snapshots with confirmation', async () => {
	let snaps = [
		{ id: '20261228-200000', created: 1798488000, size: 8192, note: 'Baseline' }
	];
	const payload = Buffer.from([ 0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02, 0x03 ]);
	const h = setup({
		handlers: {
			list: () => ({ ok: true, snapshots: snaps.slice(), max_snapshots: 5, free_kb: 4096 }),
			create: (note) => {
				const s = { id: '20261228-210000', created: 1798491600, size: 9000, note };
				snaps = [ s, ...snaps ];
				return { ok: true, snapshot: s };
			},
			download: (id) => ({ ok: true, filename: `backup-${id}.tar.gz`, data_b64: payload.toString('base64') }),
			delete: (id) => {
				snaps = snaps.filter((x) => x.id !== id);
				return { ok: true };
			}
		}
	});
	await flush();

	const sec = h.document.querySelector('[data-sec="backups"]');
	const input = sec.querySelector('.u-snap-form input');
	assert.ok(input);
	input.value = 'Before VLAN change';
	input.dispatchEvent(new h.window.Event('input'));
	sec.querySelector('[data-snap-action="create"]').click();
	await flush();

	assert.deepEqual(h.calls.create, [ 'Before VLAN change' ]);
	assert.equal(h.document.activeElement.dataset.snapAction, 'create');
	assert.equal(sec.querySelector('.u-snap-form input').value, '');
	assert.equal(sec.querySelectorAll('.u-snap-row').length, 2);
	assert.match(sec.textContent, /Before VLAN change/);
	assert.match(sec.querySelector('[role="status"]').textContent, /Snapshot saved\./);

	// Download triggers Blob URL and anchor download
	sec.querySelector('[data-snap-action="download"][data-snapshot-id="20261228-210000"]').click();
	await flush();
	assert.deepEqual(h.calls.download, [ '20261228-210000' ]);
	assert.equal(h.document.activeElement.dataset.snapshotId, '20261228-210000');
	assert.equal(h.createdBlobs.length, 1);
	assert.equal(h.createdBlobs[0].type, 'application/gzip');
	assert.equal(h.createdBlobs[0].size, payload.length);
	assert.deepEqual(h.clickedDownloads, [ { href: 'blob:test/1', download: 'backup-20261228-210000.tar.gz' } ]);

	// Delete opens confirmation modal; Cancel keeps snapshot
	sec.querySelector('[data-snap-action="delete"][data-snapshot-id="20261228-200000"]').click();
	let dialog = h.document.querySelector('dialog');
	assert.ok(dialog);
	assert.match(dialog.textContent, /Baseline/);
	[...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
	await flush();
	assert.equal(h.calls.delete.length, 0);
	assert.equal(sec.querySelectorAll('.u-snap-row').length, 2);

	// Confirming Delete removes snapshot and refreshes list
	sec.querySelector('[data-snap-action="delete"][data-snapshot-id="20261228-200000"]').click();
	dialog = h.document.querySelector('dialog');
	[...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Delete').click();
	await flush();
	assert.deepEqual(h.calls.delete, [ '20261228-200000' ]);
	assert.equal(h.document.activeElement.dataset.snapAction, 'create');
	assert.equal(sec.querySelectorAll('.u-snap-row').length, 1);
	assert.doesNotMatch(sec.textContent, /Baseline/);
	assert.match(sec.querySelector('[role="status"]').textContent, /Snapshot deleted\./);
});

test('create errors display an alert without losing the entered note', async () => {
	const h = setup({
		handlers: {
			create: () => ({ ok: false, error: 'low_space' })
		}
	});
	await flush();
	const sec = h.document.querySelector('[data-sec="backups"]');
	const input = sec.querySelector('.u-snap-form input');
	input.value = 'Keep this note';
	input.dispatchEvent(new h.window.Event('input'));
	input.focus();
	input.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Enter' }));
	await flush();
	assert.equal(h.document.activeElement, sec.querySelector('.u-snap-form input'));
	assert.match(sec.querySelector('[role="alert"]').textContent, /Not enough free space/);
	assert.equal(sec.querySelector('.u-snap-form input').value, 'Keep this note');
});

test('download too_large error displays an alert without creating a Blob', async () => {
	const h = setup({
		snapshots: [ { id: '20261228-200000', created: 1798488000, size: 786432, note: 'Oversized' } ],
		handlers: {
			download: () => ({ ok: false, error: 'too_large', max_bytes: 716800 })
		}
	});
	await flush();
	const sec = h.document.querySelector('[data-sec="backups"]');
	sec.querySelector('[data-snap-action="download"][data-snapshot-id="20261228-200000"]').click();
	await flush();
	assert.match(sec.querySelector('[role="alert"]').textContent, /too large to download/i);
	assert.equal(h.createdBlobs.length, 0);
});

test('read-only session shows snapshot metadata list without create, download, or delete controls', async () => {
	const h = setup({
		writable: false,
		snapshots: [ { id: '20261228-200000', created: 1798488000, size: 5000, note: 'Read-only view' } ]
	});
	await flush();

	const sec = h.document.querySelector('[data-sec="backups"]');
	const snap = sec.querySelector('.u-snap');
	assert.equal(snap.hidden, false);
	assert.match(snap.textContent, /Read-only view/);
	assert.equal(sec.querySelector('button'), null);
	assert.match(snap.textContent, /5000 B/);
	assert.equal(snap.querySelector('input'), null);
	assert.equal(snap.querySelector('[data-snap-action="create"]'), null);
	assert.equal(snap.querySelector('[data-snap-action="download"]'), null);
	assert.equal(snap.querySelector('[data-snap-action="delete"]'), null);
	assert.equal(snap.querySelector('[data-snap-action="restore"]'), null);

	// Programmatic calls are also blocked in read-only mode
	await h.view.createSnapshot();
	await h.view.downloadSnapshot('20261228-200000');
	await h.view.deleteSnapshot('20261228-200000');
	await h.view.confirmRestoreSnapshot({ id: '20261228-200000' });
	await h.view.restoreSnapshot('20261228-200000', '192.168.8.1');
	assert.equal(h.calls.create.length, 0);
	assert.equal(h.calls.download.length, 0);
	assert.equal(h.calls.delete.length, 0);
	assert.equal(h.calls.inspect.length, 0);
	assert.equal(h.calls.restore.length, 0);
});

test('a busy backup never saves an empty file', async () => {
	const h = setup({ handlers: { backup: () => new Blob([]) } });
	const button = h.document.querySelector('[data-sec="backups"] button');
	button.click();
	await flush();
	assert.equal(h.clickedDownloads.length, 0);
	assert.equal(button.disabled, false);
	assert.match(h.document.body.textContent, /Could not download the backup/);
});

test('explains unsafe snapshot directory permissions to admins', async () => {
	const h = setup({ handlers: { list: () => ({ ok: false, error: 'directory' }) } });
	await flush();
	assert.match(h.document.querySelector('.u-snap [role="alert"]').textContent, /0700/);
});

test('a directory error after save or delete persists until the next successful refresh', async () => {
	for (const action of ['createSnapshot', 'deleteSnapshot']) {
		const h = setup({ handlers: { list: n => n === 2 ? { ok: false, error: 'directory' } : { ok: true, snapshots: [] } } });
		await flush();
		await h.view[action]('20261228-200000');
		const body = h.view.snapBody;
		assert.match(body.querySelector('[role="alert"]').textContent, /0700/);
		assert.equal(body.querySelector('button, [role="status"]'), null);
		await h.view.loadSnapshots(true);
		assert.equal(body.querySelector('[role="alert"]'), null);
		assert.ok(body.querySelector('[data-snap-action="create"]'));
	}
});

test('hides Saved snapshots UI gracefully when RPC is absent, fails, or returns error', async () => {
	for (const cfg of [
		{ name: 'missing', opts: { missingRpc: true } },
		{ name: 'throws', opts: { handlers: { list: () => { throw new Error('Access denied'); } } } },
		{ name: 'error', opts: { handlers: { list: () => ({ ok: false, error: 'unavailable' }) } } }
	]) {
		const h = setup(cfg.opts);
		await flush();
		const sec = h.document.querySelector('[data-sec="backups"]');
		const snap = sec.querySelector('.u-snap');
		assert.equal(snap.hidden, true, cfg.name);
		assert.equal(snap.textContent, '', cfg.name);
		assert.ok(sec.querySelector('button'), cfg.name);
		assert.ok(sec.querySelector('a[href="/admin/system/flash"]'), cfg.name);
	}
});

test('download decodes binary gzip NUL bytes accurately and always revokes Blob URL', async () => {
	const payload = Buffer.from([ 0x1f, 0x8b, 0x08, 0x00, 0x00, 0xff, 0x00, 0x7f, 0x80, 0xfe ]);
	const h = setup({
		captureTimers: true,
		snapshots: [ { id: '20261228-200000', created: 1798488000, size: payload.length, note: 'Binary' } ],
		handlers: {
			download: (id) => ({ ok: true, filename: `backup-${id}.tar.gz`, data_b64: payload.toString('base64') })
		}
	});
	await flush();

	const sec = h.document.querySelector('[data-sec="backups"]');
	sec.querySelector('[data-snap-action="download"]').click();
	await flush();

	assert.equal(h.createdBlobs.length, 1);
	const gotBytes = Buffer.concat(h.createdBlobs[0]._parts.map((p) => Buffer.from(p)));
	assert.deepEqual(gotBytes, payload);
	assert.equal(h.scheduledRevokes.length, 1);
	h.scheduledRevokes[0].fn();
	assert.deepEqual(h.revokedUrls, [ 'blob:test/1' ]);

	// Also revokes Blob URL and removes anchor even if click() throws
	const hErr = setup({
		captureTimers: true,
		snapshots: [ { id: '20261228-200000', created: 1798488000, size: payload.length, note: 'Binary' } ],
		onAnchorClick: () => { throw new Error('blocked download'); },
		handlers: {
			download: (id) => ({ ok: true, filename: `backup-${id}.tar.gz`, data_b64: payload.toString('base64') })
		}
	});
	await flush();
	const secErr = hErr.document.querySelector('[data-sec="backups"]');
	secErr.querySelector('[data-snap-action="download"]').click();
	await flush();
	assert.match(secErr.querySelector('[role="alert"]').textContent, /Could not download the snapshot\./);
	assert.equal(hErr.document.querySelector('a[download]'), null);
	assert.equal(hErr.scheduledRevokes.length, 1);
	hErr.scheduledRevokes[0].fn();
	assert.deepEqual(hErr.revokedUrls, [ 'blob:test/1' ]);
});

test('busy guards block double-clicks and show operation-specific labels during create, download, and delete', async () => {
	let resolveCreate, resolveDownload, resolveDelete;
	const snaps = [ { id: '20261228-200000', created: 1798488000, size: 4096, note: 'One' } ];
	const h = setup({
		captureTimers: true,
		snapshots: snaps,
		handlers: {
			list: () => ({ ok: true, snapshots: snaps.slice(), max_snapshots: 5, free_kb: 4096 }),
			create: () => new Promise((r) => { resolveCreate = r; }),
			download: () => new Promise((r) => { resolveDownload = r; }),
			delete: () => new Promise((r) => { resolveDelete = r; })
		}
	});
	await flush();
	const sec = h.document.querySelector('[data-sec="backups"]');

	// During create: Save button says "Saving…", all controls disabled, second call ignored
	sec.querySelector('[data-snap-action="create"]').click();
	await flush();
	assert.equal(sec.querySelector('[data-snap-action="create"]').textContent, 'Saving…');
	assert.equal(sec.querySelector('[data-snap-action="create"]').disabled, true);
	assert.equal(sec.querySelector('[data-snap-action="download"]').disabled, true);
	assert.equal(sec.querySelector('[data-snap-action="delete"]').disabled, true);
	await h.view.createSnapshot();
	await h.view.downloadSnapshot('20261228-200000');
	assert.equal(h.calls.create.length, 1);
	assert.equal(h.calls.download.length, 0);
	resolveCreate({ ok: true, snapshot: { id: '20261228-210000', created: 1798491600, size: 100, note: '' } });
	await flush();

	// During download: Save button stays "Save snapshot" (not "Saving…"), Download says "Downloading…"
	sec.querySelector('[data-snap-action="download"]').click();
	await flush();
	assert.equal(sec.querySelector('[data-snap-action="create"]').textContent, 'Save snapshot');
	assert.equal(sec.querySelector('[data-snap-action="create"]').disabled, true);
	assert.equal(sec.querySelector('[data-snap-action="download"]').textContent, 'Downloading…');
	await h.view.downloadSnapshot('20261228-200000');
	assert.equal(h.calls.download.length, 1);
	resolveDownload({ ok: true, filename: 'backup-20261228-200000.tar.gz', data_b64: Buffer.from('ok').toString('base64') });
	await flush();

	// During delete: Save button stays "Save snapshot", Delete says "Deleting…"
	sec.querySelector('[data-snap-action="delete"]').click();
	const dialog = h.document.querySelector('dialog');
	[...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Delete').click();
	await flush();
	assert.equal(sec.querySelector('[data-snap-action="create"]').textContent, 'Save snapshot');
	assert.equal(sec.querySelector('[data-snap-action="delete"]').textContent, 'Deleting…');
	await h.view.deleteSnapshot('20261228-200000');
	assert.equal(h.calls.delete.length, 1);
	resolveDelete({ ok: true });
	await flush();
	assert.equal(sec.querySelector('[data-snap-action="create"]').disabled, false);
});


test('Restore inspects first, shows details and warnings, and requires confirmation', async () => {
	const h = setup({
		snapshots: [ { id: '20261228-200000', created: 1798488000, size: 12345, note: 'Initial setup' } ],
		handlers: { inspect: () => ({ ok: true, snapshot: {
			id: '20261228-200000', created: 1798488000, size: 12345, note: 'Initial setup',
			model: 'jiorouter,ax6000-jidu6811', model_name: 'JioRouter AX6000',
			version: 'OpenWrt 24.10.0', address: '192.168.8.1',
			files: [ 'etc/config/network', 'etc/config/system', 'etc/config/._hidden' ],
			prune: { id: '20261228-180000', created: 1798480800, note: 'Old one' }
		} }) }
	});
	await flush();
	const sec = h.document.querySelector('[data-sec="backups"]');
	sec.querySelector('[data-snap-action="restore"][data-snapshot-id="20261228-200000"]').click();
	await flush();
	assert.deepEqual(h.calls.inspect, [ '20261228-200000' ]);
	assert.equal(h.calls.restore.length, 0);
	const dialog = h.document.querySelector('dialog');
	assert.ok(dialog);
	assert.match(dialog.textContent, /Restore snapshot\?/);
	assert.match(dialog.textContent, /Initial setup/);
	assert.match(dialog.textContent, /JioRouter AX6000/);
	assert.match(dialog.textContent, /OpenWrt 24\.10\.0/);
	assert.match(dialog.textContent, /http:\/\/192\.168\.8\.1/);
	const details = dialog.querySelector('details.u-snap-files');
	assert.ok(details);
	assert.equal(details.hasAttribute('open'), false);
	assert.match(details.querySelector('summary').textContent, /Show the 2 files that will be replaced/);
	assert.match(details.textContent, /\/etc\/config\/network/);
	assert.match(details.textContent, /\/etc\/config\/system/);
	assert.doesNotMatch(details.textContent, /_hidden/);
	assert.match(dialog.textContent, /Changes made after this snapshot will be lost/);
	assert.match(dialog.textContent, /router restarts/);
	assert.match(dialog.textContent, /password and router address may go back/);
	assert.match(dialog.textContent, /saved first/);
	assert.match(dialog.textContent, /oldest other snapshot from .* will be removed to make room/);
	const warn = dialog.querySelector('.u-sinfo.warn');
	assert.ok(warn);
	assert.equal(warn.querySelector('.cx-icon').dataset.icon, 'triangle-alert');
	assert.ok(Array.from(dialog.children).indexOf(warn) < Array.from(dialog.children).indexOf(dialog.querySelector('.u-snap-review')));
	[...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
	await flush();
	assert.equal(h.document.querySelector('dialog'), null);
	assert.equal(h.calls.restore.length, 0);

	sec.querySelector('[data-snap-action="restore"][data-snapshot-id="20261228-200000"]').click();
	await flush();
	const dialog2 = h.document.querySelector('dialog');
	[...dialog2.querySelectorAll('button')].find((b) => b.textContent === 'Restore and restart').click();
	await flush();
	assert.deepEqual(h.calls.restore, [ '20261228-200000' ]);
	assert.match(sec.querySelector('[role="status"]').textContent, /Settings restored\. The router is restarting\. Open http:\/\/192\.168\.8\.1 in a minute and sign in\./);
});

test('Restore never guesses the router address when the snapshot has none', async () => {
	const h = setup({
		snapshots: [ { id: '20261228-200000', created: 1798488000, size: 12345, note: 'No address' } ],
		handlers: { inspect: () => ({ ok: true, snapshot: {
			id: '20261228-200000', created: 1798488000, size: 12345, note: 'No address',
			model: 'jiorouter,ax6000-jidu6811', model_name: 'JioRouter AX6000',
			version: 'OpenWrt 24.10.0', address: '', files: [ 'etc/config/system' ]
		} }) }
	});
	await flush();
	const sec = h.document.querySelector('[data-sec="backups"]');
	sec.querySelector('[data-snap-action="restore"]').click();
	await flush();
	const dialog = h.document.querySelector('dialog');
	assert.ok(dialog);
	assert.match(dialog.textContent, /router's address/);
	assert.doesNotMatch(dialog.textContent, /127\.0\.0\.1|localhost/);
	assert.doesNotMatch(dialog.textContent, /http:\/\//);
	assert.equal(dialog.querySelector('.u-sinfo.warn .cx-icon').dataset.icon, 'triangle-alert');
});

test('Restore reports inspection errors without opening the dialog or restoring', async () => {
	for (const [error, pattern] of [
		[ 'unsafe_archive', /unsafe file paths, device files, or links that point outside the settings folders/ ],
		[ 'model_mismatch', /different router model/ ],
		[ 'invalid_archive', /not a readable configuration snapshot/ ],
		[ 'too_large', /too large to restore safely/ ],
		[ 'not_found', /no longer on the router/ ],
		[ 'recovery_needed', /Restart the router to finish the repair\./ ]
	]) {
		const h = setup({
			snapshots: [ { id: '20261228-200000', created: 1798488000, size: 12345, note: 'Bad' } ],
			handlers: { inspect: () => ({ ok: false, error }) }
		});
		await flush();
		const sec = h.document.querySelector('[data-sec="backups"]');
		sec.querySelector('[data-snap-action="restore"]').click();
		await flush();
		assert.equal(h.document.querySelector('dialog'), null, error);
		assert.match(sec.querySelector('[role="alert"]').textContent, pattern, error);
		assert.equal(h.calls.restore.length, 0, error);
	}
});

test('Restore failures explain rollback, unrecoverable state, and lost connection', async () => {
	for (const [result, pattern] of [
		[ { ok: false, error: 'restore_failed', rolled_back: true }, /previous settings were put back/ ],
		[ { ok: false, error: 'restore_failed', changed: false }, /Nothing was changed/ ],
		[ { ok: false, error: 'restore_failed', rolled_back: false, backup_id: '20261228-210500' }, /could not be put back automatically.*20261228-210500/ ],
		[ { ok: false, error: 'job_stopped', changed: false }, /Nothing was changed/ ],
		[ { ok: false, error: 'job_stopped', changed: true, rolled_back: true }, /previous settings were put back/ ],
		[ { ok: false, error: 'job_stopped', changed: true, rolled_back: null, backup_id: '20261228-210500' }, /may not have been put back automatically.*20261228-210500/ ],
		[ { ok: false, error: 'reboot_failed', restored: true }, /could not restart automatically/ ],
		[ { ok: false, error: 'marker_failed', restored: true, backup_id: '20261228-210500' }, /new settings were written.*recovery marker could not be cleared.*20261228-210500/ ],
		[ { ok: false, error: 'recovery_unavailable' }, /nothing was changed/ ],
		[ { ok: false, error: 'recovery_needed' }, /Restart the router to finish the repair\./ ],
		[ { ok: false, error: 'timeout' }, /still running/ ],
		[ { ok: false, error: 'snapshot_failed' }, /Could not save a snapshot of the current settings, so nothing was restored/ ],
		[ { ok: false, error: 'busy' }, /Another snapshot operation is already in progress/ ],
		[ () => { throw new Error('connection lost'); }, /Lost connection to the router/ ]
	]) {
		const h = setup({
			snapshots: [ { id: '20261228-200000', created: 1798488000, size: 12345, note: 'Retry' } ],
			handlers: { restore: () => typeof result === 'function' ? result() : result }
		});
		await flush();
		const sec = h.document.querySelector('[data-sec="backups"]');
		sec.querySelector('[data-snap-action="restore"]').click();
		await flush();
		const dialog = h.document.querySelector('dialog');
		[...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Restore and restart').click();
		await flush();
		assert.match(sec.querySelector('[role="alert"]').textContent, pattern);
		assert.equal(sec.querySelector('[data-snap-action="restore"]').disabled, false);
	}
});

test('Exhausted recovery warns that restoring a snapshot replaces the marker', async () => {
	const h = setup({
		snapshots: [ { id: '20261228-200000', created: 1798488000, size: 12345, note: 'Retry' } ],
		handlers: { list: () => ({ ok: true, snapshots: [ { id: '20261228-200000', created: 1798488000, size: 12345, note: 'Retry' } ], recovery: { backup_id: '20261228-210500', attempts: 2, failed: true } }) }
	});
	await flush();
	const sec = h.document.querySelector('[data-sec="backups"]');
	const alert = sec.querySelector('[role="alert"]');
	assert.match(alert.textContent, /stopped trying to put back the safety snapshot 20261228-210500 after two attempts/);
	assert.match(alert.textContent, /Restore a snapshot below to replace the recovery marker/);
	assert.match(h.view.restoreError('recovery_needed'), /Restore a snapshot below to replace the recovery marker/);
	assert.equal(sec.querySelector('[data-snap-action="restore"]').disabled, false);
});

test('Restore polls the detached job and reports its result', async () => {
	let job = null;
	let polls = 0;
	const h = setup({
		snapshots: [ { id: '20261228-200000', created: 1798488000, size: 12345, note: 'One' } ],
		handlers: {
			restore: () => {
				job = { token: 'tok', done: false, ok: null, phase: 'restoring' };
				return { ok: true, started: true, job };
			},
			list: () => {
				if (job) {
					polls++;
					if (polls >= 2) job = { ...job, done: true, ok: true, reboot: true };
				}
				return { ok: true, snapshots: [ { id: '20261228-200000', created: 1798488000, size: 12345, note: 'One' } ], restore: job };
			}
		}
	});
	h.view.jobPollMs = 5;
	await flush();
	const sec = h.document.querySelector('[data-sec="backups"]');
	await h.view.restoreSnapshot('20261228-200000', '192.168.8.1');
	assert.equal(h.calls.restore.length, 1);
	assert.ok(polls >= 2);
	assert.match(sec.querySelector('[role="status"]').textContent, /Settings restored\. The router is restarting\./);
});

test('Restore treats a vanished job after reboot as complete', async () => {
	let polls = 0;
	const h = setup({
		handlers: {
			list: () => {
				polls++;
				return { ok: true, snapshots: [], restore: polls <= 2 ? { token: 'tok', done: false, ok: null, phase: 'rebooting' } : null };
			}
		}
	});
	h.view.jobPollMs = 5;
	await flush();
	const sec = h.document.querySelector('[data-sec="backups"]');
	await waitFor(() => /Settings restored\. The router has restarted\./.test(sec.querySelector('[role="status"]')?.textContent || ''));
	assert.equal(polls, 4);
	assert.match(sec.querySelector('[role="status"]').textContent, /Settings restored\. The router has restarted\./);
});

test('Restore treats a vanished job while restoring as a lost connection', async () => {
	let polls = 0;
	const h = setup({
		handlers: {
			list: () => {
				polls++;
				return { ok: true, snapshots: [], restore: polls <= 2 ? { token: 'tok', done: false, ok: null, phase: 'restoring' } : null };
			}
		}
	});
	h.view.jobPollMs = 5;
	await flush();
	const sec = h.document.querySelector('[data-sec="backups"]');
	await waitFor(() => /Lost connection to the router/.test(sec.querySelector('[role="alert"]')?.textContent || ''));
	assert.ok(polls >= 3);
	assert.match(sec.querySelector('[role="alert"]').textContent, /Lost connection to the router/);
});

test('Restore resumes a running job after the page reloads', async () => {
	let polls = 0;
	const h = setup({
		handlers: {
			list: () => {
				polls++;
				const job = polls === 1
					? { token: 'tok', done: false, ok: null, phase: 'extracting' }
					: { token: 'tok', done: true, ok: true, reboot: true, backup_id: '20261228-210500' };
				return { ok: true, snapshots: [], restore: job };
			}
		}
	});
	h.view.jobPollMs = 5;
	await flush();
	const sec = h.document.querySelector('[data-sec="backups"]');
	await waitFor(() => /Settings restored\. The router is restarting\./.test(sec.querySelector('[role="status"]')?.textContent || ''));
	assert.equal(h.calls.restore.length, 0);
	assert.ok(polls >= 2);
	assert.match(sec.querySelector('[role="status"]').textContent, /Settings restored\. The router is restarting\./);
});

test('Restore reports a lost connection while polling the detached job', async () => {
	let job = null;
	const h = setup({
		snapshots: [ { id: '20261228-200000', created: 1798488000, size: 12345, note: 'One' } ],
		handlers: {
			restore: () => {
				job = { token: 'tok', done: false, ok: null, phase: 'restoring' };
				return { ok: true, started: true, job };
			},
			list: () => {
				if (job) throw new Error('connection lost');
				return { ok: true, snapshots: [ { id: '20261228-200000', created: 1798488000, size: 12345, note: 'One' } ] };
			}
		}
	});
	h.view.jobPollMs = 5;
	await flush();
	const sec = h.document.querySelector('[data-sec="backups"]') || h.document.querySelector('[data-sec="backups"]');
	await h.view.restoreSnapshot('20261228-200000', '192.168.8.1');
	assert.match(sec.querySelector('[role="alert"]').textContent, /Lost connection to the router/);
});

test('Restore failure refreshes the snapshot list and keeps the error', async () => {
	const h = setup({
		snapshots: [ { id: '20261228-200000', created: 1798488000, size: 12345, note: 'Retry' } ],
		handlers: {
			list: n => n === 1
				? { ok: true, snapshots: [ { id: '20261228-200000', created: 1798488000, size: 12345, note: 'Retry' } ], max_snapshots: 5, free_kb: 2048 }
				: { ok: true, snapshots: [ { id: '20261228-210500', created: 1798491900, size: 4096, note: 'Before restore' } ], max_snapshots: 5, free_kb: 2048 },
			restore: () => ({ ok: false, error: 'restore_failed', rolled_back: true, backup_id: '20261228-210500' })
		}
	});
	await flush();
	const sec = h.document.querySelector('[data-sec="backups"]');
	sec.querySelector('[data-snap-action="restore"]').click();
	await flush();
	const dialog = h.document.querySelector('dialog');
	[...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Restore and restart').click();
	await flush();
	assert.equal(h.calls.list, 2);
	assert.ok(sec.querySelector('[data-snap-action="restore"][data-snapshot-id="20261228-210500"]'));
	assert.match(sec.querySelector('[role="alert"]').textContent, /previous settings were put back/);
});

test('Restore blocks double-clicks while inspecting or restoring', async () => {
	let resolveInspect, resolveRestore;
	const h = setup({
		snapshots: [ { id: '20261228-200000', created: 1798488000, size: 12345, note: 'One' } ],
		handlers: {
			inspect: () => new Promise((r) => { resolveInspect = r; }),
			restore: () => new Promise((r) => { resolveRestore = r; })
		}
	});
	await flush();
	const sec = h.document.querySelector('[data-sec="backups"]');
	sec.querySelector('[data-snap-action="restore"]').click();
	await flush();
	assert.equal(sec.querySelector('[data-snap-action="restore"]').textContent, 'Checking…');
	assert.equal(sec.querySelector('[data-snap-action="restore"]').disabled, true);
	await h.view.confirmRestoreSnapshot({ id: '20261228-200000' });
	assert.equal(h.calls.inspect.length, 1);
	resolveInspect({ ok: true, snapshot: {
		id: '20261228-200000', created: 1798488000, note: 'One', model: 'm', model_name: 'M',
		version: 'v', address: '192.168.8.1', files: [ 'etc/config/system' ]
	} });
	await flush();
	const dialog = h.document.querySelector('dialog');
	[...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Restore and restart').click();
	await flush();
	assert.equal(sec.querySelector('[data-snap-action="restore"]').textContent, 'Restoring…');
	assert.equal(sec.querySelector('[data-snap-action="restore"]').disabled, true);
	await h.view.restoreSnapshot('20261228-200000', '192.168.8.1');
	assert.equal(h.calls.restore.length, 1);
	resolveRestore({ ok: true, reboot: true, backup_id: '20261228-210500' });
	await flush();
	assert.equal(sec.querySelector('[data-snap-action="restore"]').disabled, false);
});
