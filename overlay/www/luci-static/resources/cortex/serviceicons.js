'use strict';
'require baseclass';

// Left to right in services.png. Never send browsing history to an icon service.
const sites = `adobe.com airtel.in akamai.com alibaba.com amazon.com anthropic.com apple.com cloudflare.com digitalocean.com discord.com
 dropbox.com facebook.com fastly.com github.com google.com hetzner.com instagram.com jio.com linkedin.com meta.com
 microsoft.com mozilla.org muse.ai netactuate.com netflix.com openai.com oracle.com proton.me reddit.com samsung.com
 spotify.com t3.codes telegram.org tiktok.com vultr.com whatsapp.com x.com yahoo.com youtube.com zoom.us`.split(/\s+/);
const brands = sites.map(site => site.split('.')[0]);
const aliases = new Map(Object.entries({
	'googleapis.com': 'google', 'gstatic.com': 'google', 'googlevideo.com': 'youtube',
	'argotunnel.com': 'cloudflare', 'amazonaws.com': 'amazon', 'icloud.com': 'apple',
	'chatgpt.com': 'openai', 'claude.ai': 'anthropic', 'whatsapp.net': 'whatsapp', 'fbcdn.net': 'facebook'
}));

function logo(brand, label) {
	const i = brands.indexOf(brand);
	return i < 0 ? '' : E('span', { class: 'u-service', role: 'img', title: label, 'aria-label': label,
		style: `background-position-x:${100 * i / (brands.length - 1)}%` });
}

function domain(name, app) {
	const site = name.toLowerCase().replace(/\.$/, '').split('.').slice(-2).join('.');
	const brand = aliases.get(site) || brands[sites.indexOf(site)] || app?.toLowerCase();
	return logo(brand, app || site) || E('span', { class: 'u-site-letter', 'aria-hidden': 'true', 'data-letter': site.charAt(0).toUpperCase() });
}

function brandFor(name) {
	return name.toLowerCase().split(/[ .,(]/)[0];
}

function provider(name) {
	return logo(brandFor(name), name);
}

function group(totals) {
	const icons = [], seen = new Set();
	for (const [name, value] of Object.entries(totals || {}).sort((a, b) => b[1] - a[1])) {
		const brand = brandFor(name);
		if (!brands.includes(brand) || !(value > 0) || seen.has(brand)) continue;
		seen.add(brand);
		icons.push(logo(brand, name));
		if (icons.length === 3) break;
	}
	return icons.length ? E('span', { class: 'u-services' }, icons) : '';
}

function flag(code) {
	if (!code || code === 'ZZ' || !/^[A-Z]{2}$/.test(code)) return '';
	return E('span', { class: 'u-country-flag', 'aria-hidden': 'true' }, [
		String.fromCodePoint(...Array.from(code, c => c.charCodeAt(0) + 127397))
	]);
}

return baseclass.extend({ domain, provider, group, flag });
