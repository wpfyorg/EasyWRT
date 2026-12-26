// ucode -L "$PWD/overlay/usr/share/ucode/*.uc" tests/identity.uc
import { identify } from 'cortex.clientid.classify';

const client = (hostname, services, host) => identify({
	mac: '02:00:00:00:00:01', oui: { vendor: 'Samsung', source: 'oui' },
	dhcp: { hostname }, mdns: { host, services }
});

for (let row in [ [ 'V2321', 'vivo', 'phone' ], [ 'LG-G8X', 'LG', 'phone' ],
                  [ 'MiTV-AXSO1', 'Xiaomi', 'tv' ], [ 'umbrel', null, 'server' ],
                  [ 'V23210', null, 'unknown' ], [ 'JMSC200A', null, 'unknown' ] ]) {
	const c = client(row[0]);
	assert(c.vendor == row[1] && c.class == row[2], row[0]);
}

// Bare factory model codes get maker and class, never an invented model name.
for (let row in [ [ 'V2515A', 'vivo', 'phone' ], [ 'OnePlus-CPH9999', 'OnePlus', 'phone' ],
                  [ 'V2515', 'vivo', 'phone' ], [ 'vivo-V2515.lan', 'vivo', 'phone' ],
                  [ 'SM-S938B', 'Samsung', 'phone' ], [ 'SM-X910', 'Samsung', 'tablet' ],
                  [ 'Samsung-SM-X910.local', 'Samsung', 'tablet' ], [ 'RMX3851', 'realme', 'phone' ],
                  [ 'CPH2467', 'OPPO', 'phone' ], [ '2312DRA50I', 'Xiaomi', 'phone' ] ]) {
	const c = client(row[0]);
	assert(c.vendor == row[1] && c.class == row[2] && c.os == 'Android' && c.model == null, row[0]);
}

for (let name in [ 'V2', 'V25150000', 'SM-', 'deadbeefcafe', 'client-5aed' ]) {
	const c = client(name);
	assert(c.class == 'unknown' && !c.vendor, name);
}
assert(client('2024laptop').vendor != 'Xiaomi', '2024laptop');
const macmini = client('Mac-mini');
assert(macmini.vendor == 'Apple' && macmini.class == 'desktop', 'Mac-mini');

for (let names in [ [ 'V2321', 'MiTV-AXS' ], [ 'MiTV-AXS', 'V2321' ] ]) {
	const tie = client(names[0], {}, names[1]);
	assert(tie.identity_conflict && tie.class_conflict && !tie.vendor && !tie.model, 'conflicting hosts');
}
const cast = client(null, { '_googlecast._tcp': { txt: { md: 'MiTV-AXS' } } });
assert(cast.class == 'tv' && cast.vendor == 'Xiaomi', 'Cast is not a hardware maker');
const shared = client(null, { '_raop._tcp': {}, '_spotify-connect._tcp': {},
	'_http._tcp': { txt: { model: 'iPhone14,2', usb_mfg: 'Canon', usb_mdl: 'Printer' } } });
assert(!shared.vendor && !shared.model && shared.class == 'unknown', 'unrelated service keys');
const printer = client(null, { '_ipps._tcp': { txt: { usb_mfg: 'Canon', usb_mdl: 'Example' } } });
assert(printer.vendor == 'Canon' && printer.class == 'printer', 'printer manufacturer');
print('Identity fixtures passed\n');
