'use strict';
'require baseclass';
'require ui';

const icons = {
	status: 'gauge', network: 'network', system: 'settings', services: 'server-cog',
	vpn: 'lock', statistics: 'chart-line', logout: 'log-out', overview: 'layout-grid',
	routes: 'route', nftables: 'shield', iptables: 'shield', logs: 'scroll-text',
	processes: 'cpu', channel_analysis: 'radio-tower', realtime: 'activity',
	admin: 'key-round', 'package-manager': 'box', startup: 'power', crontab: 'clock',
	mounts: 'hard-drive', leds: 'zap', flash: 'archive', reboot: 'refresh-cw',
	attendedsysupgrade: 'hard-drive-download', wireless: 'wifi', switch: 'ethernet-port',
	dhcp: 'monitor-smartphone', dns: 'globe', diagnostics: 'scan', firewall: 'shield'
};

function icon(name) {
	const ns = 'http://www.w3.org/2000/svg';
	const svg = document.createElementNS(ns, 'svg');
	const use = document.createElementNS(ns, 'use');
	use.setAttribute('href', `${L.env.media}/icons.svg#i-${name}`);
	svg.setAttribute('class', 'cx-icon');
	svg.setAttribute('aria-hidden', 'true');
	svg.appendChild(use);
	return svg;
}

function current(path) {
	return path.every((part, i) => L.env.dispatchpath[i] === part);
}

function railLink(node, path, active, shortcut = false) {
	const label = _(node.title);
	const link = E('a', {
		class: 'u-rail-i' + (active ? ' active' : ''), href: L.url(...path),
		'aria-label': label, 'data-label': label
	}, [icon(icons[node.name] || 'puzzle')]);
	if (node.name !== 'logout') link.title = label;
	if (active) link.setAttribute('aria-current', 'location');
	if (shortcut) link.appendChild(E('span', {}, [label]));
	const rail = document.getElementById(node.name === 'logout' ? 'u-railbot' : 'u-railtop');
	rail.appendChild(E('li', {}, [link]));
}

function setupDrawer(side, search) {
	const toggle = document.querySelector('.u-setbar');
	const scrim = document.getElementById('u-scrim');
	const mobile = window.matchMedia('(max-width: 768px)');
	const close = E('button', { type: 'button', 'aria-label': _('Close'), class: 'ew-close' }, [icon('x')]);
	side.prepend(close);
	toggle.setAttribute('aria-label', _('Menu'));
	toggle.replaceChildren(icon('menu'));
	const setOpen = open => {
		document.body.classList.toggle('u-side-open', open);
		toggle.setAttribute('aria-expanded', String(open || !mobile.matches));
		if (open) search.focus();
		else if (mobile.matches && side.contains(document.activeElement)) toggle.focus();
	};
	setOpen(false);
	mobile.addEventListener('change', () => setOpen(false));
	toggle.onclick = () => setOpen(true);
	close.onclick = scrim.onclick = () => setOpen(false);
	document.addEventListener('keydown', event => {
		if (!document.body.classList.contains('u-side-open')) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			setOpen(false);
		}
		else if (event.key === 'Tab') {
			const last = side.querySelectorAll('li:not([hidden]) > a');
			const end = last[last.length - 1] || search;
			if (document.activeElement === (event.shiftKey ? close : end)) {
				event.preventDefault();
				(event.shiftKey ? end : close).focus();
			}
		}
	});
}

return baseclass.extend({
	__init__() {
		const side = document.getElementById('u-side');
		if (!side) return;
		const search = document.getElementById('u-snav-q');
		search.setAttribute('aria-label', _('Search'));
		search.setAttribute('aria-controls', 'u-snav-list');
		search.parentNode.prepend(icon('search'));
		side.setAttribute('aria-label', _('Menu'));
		document.getElementById('u-rail').setAttribute('aria-label', _('Shortcuts'));
		setupDrawer(side, search);
		ui.menu.load().then(tree => this.render(tree, search)).catch(err =>
			ui.addNotification(null, E('p', {}, [String(err)]), 'error'));
	},

	render(tree, search) {
		const list = document.getElementById('u-snav-list');
		const empty = E('li', { role: 'status', class: 'u-snav-cap' });
		const groups = [];
		// getChildren resolves aliases, order and LuCI's session-specific visibility.
		for (const mode of ui.menu.getChildren(tree)) {
			const sections = ui.menu.getChildren(mode);
			for (const section of sections.length ? sections : [mode]) {
				const base = section === mode ? [mode.name] : [mode.name, section.name];
				const pages = ui.menu.getChildren(section);
				const heading = E('li', { class: 'u-snav-cap' }, [_(section.title)]);
				const links = [];
				if (pages.length) list.appendChild(heading);
				railLink(section, pages.length ? base.concat(pages[0].name) : base, current(base));
				for (const page of pages.length ? pages : [section]) {
					const dest = page === section ? base : base.concat(page.name);
					const active = current(dest);
					const link = E('a', {
						class: 'u-snav-i' + (active ? ' active' : ''), href: L.url(...dest)
					}, [icon(icons[page.name] || 'puzzle'), E('span', {}, [_(page.title)])]);
					if (active) {
						link.setAttribute('aria-current', dest.length === L.env.dispatchpath.length ? 'page' : 'location');
						this.tabs(page, dest);
					}
					if (dest.join('/') === 'admin/system/package-manager') {
						railLink(page, dest, active, true);
						// Menu loading can finish before LuCI initializes its feature cache.
						// A missing badge must never interrupt the rest of navigation.
						Promise.resolve().then(() => L.probeSystemFeatures()).then(features => {
							if (features) link.appendChild(E('small', {}, [features.apk ? 'APK' : 'OPKG']));
						}).catch(() => {});
					}
					const item = E('li', {}, [link]);
					list.appendChild(item);
					links.push({ item, text: [heading.textContent, _(page.title), page.name, page.name === 'package-manager' ? 'apk opkg' : ''].join(' ').toLocaleLowerCase() });
				}
				groups.push({ heading, links });
			}
		}
		list.appendChild(empty);
		search.oninput = () => {
			const query = search.value.trim().toLocaleLowerCase();
			for (const { heading, links } of groups) {
				for (const { item, text } of links) item.hidden = !text.includes(query);
				heading.hidden = links.every(({ item }) => item.hidden);
			}
			empty.textContent = groups.every(group => group.heading.hidden) ? _('No results') : '';
			list.scrollTop = 0;
		};
		search.oninput();
		const selected = list.querySelector('a.active');
		if (selected) selected.scrollIntoView({ block: 'nearest' });
	},

	tabs(node, base) {
		const children = ui.menu.getChildren(node);
		if (!children.length) return;
		const container = document.getElementById('tabmenu');
		const tabs = E('ul', { class: 'tabs', 'aria-label': _(node.title) });
		container.style.display = '';
		container.appendChild(tabs);
		for (const child of children) {
			const dest = base.concat(child.name);
			const active = current(dest);
			const link = E('a', { href: L.url(...dest) }, [_(child.title)]);
			tabs.appendChild(E('li', { class: `tabmenu-item-${child.name}${active ? ' active' : ''}` }, [link]));
			if (active) {
				link.setAttribute('aria-current', dest.length === L.env.dispatchpath.length ? 'page' : 'location');
				tabs.scrollLeft = link.offsetLeft - tabs.offsetLeft;
				this.tabs(child, dest);
			}
		}
	}
});
