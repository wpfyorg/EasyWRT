'use strict';
'require baseclass';
'require cortex.marks as marks';
'require cortex.brands as brands';
'require cortex.data as data';

const has = (map, name) => Object.prototype.hasOwnProperty.call(map, name);
const serviceTypes = {
	'_ipp._tcp': 'printer', '_ipps._tcp': 'ipps', '_printer._tcp': 'printer',
	'_androidtvremote2._tcp': 'androidtv', '_raop._tcp': 'raop'
};

function identity(c, snapshot) {
	const id = c.ident || {}, alias = id.alias || {};
	if (id.override || id.dev_match === 'override') return {};
	if (id.identity_conflict && !alias.vendor && !alias.model)
		return { brand: null, label: alias.name || c.display || c.name || c.mac };
	const d = !snapshot?.stale && !snapshot?.unavailable && snapshot?.devices?.get(c.mac) || {};
	const local = id.private_mac || (parseInt(String(c.mac).slice(0, 2), 16) & 2);
	const vendor = (!local || id.vendor_source === 'fingerprint') && c.vendor !== _('Private') && c.vendor;
	const host = c.hostname || d.host || '';
	const name = alias.name || c.name || d.name || '';
	const raw = alias.model || id.model || c.model || d.model || (id.dev_match === 'model' && c.dev?.name) || '';
	const product = !alias.vendor && data.localProduct(raw || (!alias.name && name) || host);
	const model = alias.model || product?.model || raw;
	// Resolve model evidence separately so a network adapter OUI cannot mask it.
	const inferred = model && marks.classify({ mdns: { model } }).maker;
	const maker = alias.vendor || product?.maker || inferred || brands.match(model) ||
		(id.vendor_source === 'fingerprint' && vendor) || id.brand ||
		(id.dev_match === 'model' && id.dev_vendor) || d.maker ||
		brands.match(host || (!alias.name && name)) || vendor || '';
	const services = (id.services || []).map(s => serviceTypes[s]).filter(Boolean);
	const result = marks.classify({ mac: local ? '' : c.mac, name: alias.name ? '' : name, host,
		mdns: { maker: brands.match(maker) || maker, model, services } });
	if (alias.name) result.label = alias.name;
	else if (product && !alias.model && (!name || data.localProduct(name)))
		result.label = product.label || model;
	else if (!name && !host)
		result.label = model || c.display || c.mac;
	if (product && !id.class_conflict && !alias.class && !alias.icon) {
		result.ic = product.kind;
		result.kind = data.kindName(product.kind);
	}
	return result;
}

function pathLogo(mark, size, app) {
	if (mark.g) {
		const svg = data.svgEl('svg', { viewBox: '0 0 48 48', width: size, height: size, 'aria-hidden': 'true', class: 'ew-mark' });
		for (const path of marks.google) svg.appendChild(data.svgEl('path', path));
		return svg;
	}
	if (!mark.p) return null;
	const svg = data.svgEl('svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true' });
	svg.appendChild(data.svgEl('path', { d: mark.p, fill: (mark.c || mark.fg || (app ? '#fff' : 'currentColor')).replace('var(--t1)', 'var(--u-t1)') }));
	return E('span', { class: 'ew-mark', style: app ? `background:${mark.bg || 'var(--u-blue)'};padding:3px` : '' }, [svg]);
}

function logo(mark, size, app) {
	if (!mark) return null;
	if (mark.img) {
		const img = E('img', { src: mark.img, width: size, height: size, alt: '', class: 'ew-mark',
			loading: 'lazy', decoding: 'async' });
		img.onerror = () => {
			const fallback = pathLogo(mark, size, app);
			if (!img.parentNode) return;
			if (fallback) img.parentNode.replaceChild(fallback, img);
			else img.parentNode.removeChild(img);
		};
		return img;
	}
	return pathLogo(mark, size, app);
}

function ranking(snapshot, key) {
	if (!snapshot?.available || snapshot.unavailable || snapshot.stale) return [];
	return (snapshot[key] || []).filter(r => r.name && r.queries > 0);
}

return baseclass.extend({
	identity, ranking,
	// Only fill an absent type; never change a chosen glyph or break a tie.
	glyph(c) {
		if (!c || c.kind && c.kind !== 'generic' || c.ident?.alias?.icon || c.ident?.alias?.class || c.ident?.class_conflict)
			return c?.kind || 'generic';
		const { ic } = identity(c);
		const kind = { pc: 'desktop', media: 'streaming', storage: 'server', wearable: 'watch', gw: 'router' }[ic] || ic;
		return data.classGlyph(kind);
	},
	device(c, snapshot, size = 24) {
		if (!c || c.gateway || c.ident?.alias?.icon || c.ident?.alias?.class) return null;
		const { brand, maker } = identity(c, snapshot);
		if (has(marks.brands, brand)) return logo(marks.brands[brand], size, false);
		return maker ? brands.mark(maker, size) : null;
	},
	// The brand mark to draw on a device picture: brands.path, or null.
	mark(c, snapshot) {
		if (!c || c.gateway) return null;
		const { brand, maker } = identity(c, snapshot);
		const mark = brands.path(has(marks.brands, brand) ? brand : maker);
		// platforms and operating systems are not printed on the device
		return /^(android|chrome|windows|homeassistant|esphome|openwrt|proxmox|tasmota|truenas|unraid)$/.test(mark?.key) ? null : mark;
	},
	app(name, size = 22) {
		if (has(marks.apps, name)) return logo(marks.apps[name], size, true);
		const normalized = String(name).trim().toLowerCase();
		const match = Object.keys(marks.apps).find(k => k.toLowerCase() === normalized);
		if (match) return logo(marks.apps[match], size, true);
		const key = normalized.replace(/[^a-z0-9]/g, '');
		if (has(marks.brands, key)) return logo(marks.brands[key], size, false);
		const initials = String(name).split(/[. -]/)[0].slice(0, 2).toUpperCase();
		return E('span', { 'class': 'u-dapp' }, [initials || '?']);
	}
});
